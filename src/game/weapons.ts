import {
  groundHeightAtXZ,
  latToZ,
  lngToX,
  queryStaticCollidersNear,
} from './geo';
import { triggerCrimeAlert } from './physics';
import type { Pedestrian, PlayerState, StaticCollider, Vehicle, WeaponId } from './types';

export interface WeaponSlotMeta {
  id: WeaponId;
  name: string;
  subtitle: string;
  angleRad: number;
}

export const WEAPON_WHEEL_SLOTS: ReadonlyArray<WeaponSlotMeta> = [
  {
    id: 'unarmed',
    name: 'Sin arma',
    subtitle: 'Puños · Manos libres',
    angleRad: Math.PI, // West / Left
  },
  {
    id: 'pistol',
    name: 'Pistola 9mm',
    subtitle: 'Semi-automática · 12 balas',
    angleRad: 0, // East / Right
  },
];

export const PISTOL_MAX_RANGE_M = 115;
export const PISTOL_COOLDOWN_SEC = 0.22;
export const PISTOL_RELOAD_SEC = 0.85;
export const PISTOL_MAG_SIZE = 12;

const PANIC_SHOT_QUOTES = [
  '¡AUXILIO! ¡ME DISPARARON!',
  '¡AYUDA! ¡ESTÁN DISPARANDO!',
  '¡CORRAN, TIENE UN ARMA!',
  '¡POLICÍA! ¡AUXILIO POR FAVOR!',
  '¡NO ME DISPARE, POR FAVOR!',
];

const PANIC_WITNESS_QUOTES = [
  '¡AUXILIO! ¡ALGUIEN ESTÁ DISPARANDO!',
  '¡CORRAN! ¡TIENE UNA PISTOLA!',
  '¡LLAMEN A LA POLICÍA YA!',
  '¡CUIDADO, ESTÁ ARMADO!',
  '¡MIERDA, ESCUCHÉ UN DISPARO!',
];

const POLICE_SHOT_QUOTES = [
  '¡AGENTE BAJO FUEGO! ¡REFUERZOS YA!',
  '¡SUELTE EL ARMA INMEDIATAMENTE!',
  '¡DISPAROS EN EL SECTOR! ¡CUBRANSE!',
];

export function selectWeaponFromWheelVector(
  dx: number,
  dy: number,
  currentWeapon: WeaponId,
  deadzone = 0.22
): WeaponId {
  const mag = Math.hypot(dx, dy);
  if (mag < deadzone) return currentWeapon;
  // Horizontal split cleanly maps Left (West) -> unarmed, Right (East) -> pistol
  return dx >= 0 ? 'pistol' : 'unarmed';
}

export type WeaponHitKind = 'none' | 'ped' | 'vehicle' | 'building' | 'ground';

export interface WeaponRayHit {
  kind: WeaponHitKind;
  distance: number;
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  targetId?: string;
  isHeadshot?: boolean;
  localX?: number;
  localY?: number;
  localZ?: number;
  localNx?: number;
  localNy?: number;
  localNz?: number;
}

function intersectRayAabb3D(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number,
  maxDist: number
): { t: number; nx: number; ny: number; nz: number } | null {
  let tMin = 0.25;
  let tMax = maxDist;
  let hitNx = 0;
  let hitNy = 0;
  let hitNz = 0;

  const checkAxis = (
    o: number,
    d: number,
    bMin: number,
    bMax: number,
    ax: number,
    ay: number,
    az: number
  ): boolean => {
    if (Math.abs(d) < 1e-7) {
      return o >= bMin && o <= bMax;
    }
    const inv = 1 / d;
    let t1 = (bMin - o) * inv;
    let t2 = (bMax - o) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      hitNx = ax * sign;
      hitNy = ay * sign;
      hitNz = az * sign;
    }
    if (t2 < tMax) {
      tMax = t2;
    }
    return tMin <= tMax;
  };

  if (!checkAxis(ox, dx, minX, maxX, 1, 0, 0)) return null;
  if (!checkAxis(oy, dy, minY, maxY, 0, 1, 0)) return null;
  if (!checkAxis(oz, dz, minZ, maxZ, 0, 0, 1)) return null;

  if (tMin <= 0.25 || tMin > maxDist) return null;
  return { t: tMin, nx: hitNx, ny: hitNy, nz: hitNz };
}

function intersectRayVerticalCylinder(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cz: number,
  radius: number,
  minY: number,
  maxY: number,
  maxDist: number
): { t: number; nx: number; ny: number; nz: number } | null {
  const fx = ox - cx;
  const fz = oz - cz;
  const a = dx * dx + dz * dz;
  let bestT = Infinity;
  let bNx = 0;
  let bNy = 0;
  let bNz = 0;

  if (a > 1e-7) {
    const b = 2 * (fx * dx + fz * dz);
    const c = fx * fx + fz * fz - radius * radius;
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sqrtD = Math.sqrt(disc);
      const t = (-b - sqrtD) / (2 * a);
      if (t > 0.25 && t <= maxDist) {
        const hy = oy + dy * t;
        if (hy >= minY && hy <= maxY) {
          const hx = ox + dx * t;
          const hz = oz + dz * t;
          const invR = 1 / Math.max(0.001, Math.hypot(hx - cx, hz - cz));
          bestT = t;
          bNx = (hx - cx) * invR;
          bNy = 0;
          bNz = (hz - cz) * invR;
        }
      }
    }
  }

  // Top cap intersection
  if (dy < -1e-5) {
    const tTop = (maxY - oy) / dy;
    if (tTop > 0.25 && tTop < bestT && tTop <= maxDist) {
      const hx = ox + dx * tTop - cx;
      const hz = oz + dz * tTop - cz;
      if (hx * hx + hz * hz <= radius * radius) {
        bestT = tTop;
        bNx = 0;
        bNy = 1;
        bNz = 0;
      }
    }
  }

  return Number.isFinite(bestT) ? { t: bestT, nx: bNx, ny: bNy, nz: bNz } : null;
}

function pointInPoly2D(px: number, pz: number, pts: ReadonlyArray<readonly [number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function intersectRayExtrudedCollider(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  col: StaticCollider,
  maxDist: number
): { t: number; nx: number; ny: number; nz: number } | null {
  const gy = groundHeightAtXZ(col.x, col.z);
  const minY = gy - 1.2;
  const maxY = gy + (col.height ?? 6.0);

  if (col.kind === 'circle') {
    return intersectRayVerticalCylinder(ox, oy, oz, dx, dy, dz, col.x, col.z, col.radius, minY, maxY, maxDist);
  }
  if (col.kind === 'box') {
    return intersectRayAabb3D(
      ox,
      oy,
      oz,
      dx,
      dy,
      dz,
      col.x - col.halfW,
      col.x + col.halfW,
      minY,
      maxY,
      col.z - col.halfD,
      col.z + col.halfD,
      maxDist
    );
  }

  // Broad-phase bounding sphere check against polygon building
  const rBound = col.radius + 1.0;
  const toCx = col.x - ox;
  const toCz = col.z - oz;
  const proj = toCx * dx + toCz * dz;
  if (proj < -rBound || proj > maxDist + rBound) return null;

  let bestT = Infinity;
  let bNx = 0;
  let bNy = 0;
  let bNz = 0;

  const pts = col.pts;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const p1x = pts[j][0];
    const p1z = pts[j][1];
    const p2x = pts[i][0];
    const p2z = pts[i][1];
    const ex = p2x - p1x;
    const ez = p2z - p1z;
    const edgeLen = Math.hypot(ex, ez);
    if (edgeLen < 0.05) continue;

    const denom = dx * ez - dz * ex;
    if (Math.abs(denom) < 1e-6) continue;
    const qpx = p1x - ox;
    const qpz = p1z - oz;
    const t = (qpx * ez - qpz * ex) / denom;
    const u = (qpx * dz - qpz * dx) / denom;
    if (t > 0.25 && t < bestT && t <= maxDist && u >= 0 && u <= 1) {
      const hy = oy + dy * t;
      if (hy >= minY && hy <= maxY) {
        // Outward normal facing the ray origin
        let nx = ez / edgeLen;
        let nz = -ex / edgeLen;
        if (nx * dx + nz * dz > 0) {
          nx = -nx;
          nz = -nz;
        }
        bestT = t;
        bNx = nx;
        bNy = 0;
        bNz = nz;
      }
    }
  }

  // Optional roof hit if shooting downward from elevated hill/camera
  if (dy < -1e-5) {
    const tRoof = (maxY - oy) / dy;
    if (tRoof > 0.25 && tRoof < bestT && tRoof <= maxDist) {
      const hx = ox + dx * tRoof;
      const hz = oz + dz * tRoof;
      if (pointInPoly2D(hx, hz, pts)) {
        bestT = tRoof;
        bNx = 0;
        bNy = 1;
        bNz = 0;
      }
    }
  }

  return Number.isFinite(bestT) ? { t: bestT, nx: bNx, ny: bNy, nz: bNz } : null;
}

/**
 * Casts a 3D hit-scan ray against Caldas static buildings/props, vehicles, standing
 * pedestrians, and terrain ground. Returns exact impact position, surface normal,
 * and local vehicle coordinates (when hitting a vehicle) for attached decals.
 */
export function castWeaponRay(
  originX: number,
  originY: number,
  originZ: number,
  dirX: number,
  dirY: number,
  dirZ: number,
  maxDist: number,
  vehicles: ReadonlyArray<Vehicle>,
  peds: ReadonlyArray<Pedestrian>,
  ignoreVehicleId?: string | null
): WeaponRayHit {
  const dirLen = Math.hypot(dirX, dirY, dirZ) || 1;
  const dx = dirX / dirLen;
  const dy = dirY / dirLen;
  const dz = dirZ / dirLen;

  let best: WeaponRayHit = {
    kind: 'none',
    distance: maxDist,
    x: originX + dx * maxDist,
    y: originY + dy * maxDist,
    z: originZ + dz * maxDist,
    nx: -dx,
    ny: -dy,
    nz: -dz,
  };

  // 1. World buildings & static colliders along ray bounding box
  const midX = originX + dx * (maxDist * 0.5);
  const midZ = originZ + dz * (maxDist * 0.5);
  const nearbyCols = queryStaticCollidersNear(midX, midZ, maxDist * 0.55 + 12);
  for (let i = 0; i < nearbyCols.length; i++) {
    const res = intersectRayExtrudedCollider(
      originX,
      originY,
      originZ,
      dx,
      dy,
      dz,
      nearbyCols[i],
      best.distance
    );
    if (res && res.t < best.distance) {
      best = {
        kind: 'building',
        distance: res.t,
        x: originX + dx * res.t,
        y: originY + dy * res.t,
        z: originZ + dz * res.t,
        nx: res.nx,
        ny: res.ny,
        nz: res.nz,
        targetId: nearbyCols[i].id,
      };
    }
  }

  // 2. Terrain ground heightfield march + binary refinement
  const marchStep = 2.5;
  let prevT = 0.25;
  for (let t = 2.5; t <= best.distance; t += marchStep) {
    const gx = originX + dx * t;
    const gyRay = originY + dy * t;
    const gz = originZ + dz * t;
    const terrainY = groundHeightAtXZ(gx, gz) + 0.08;
    if (gyRay <= terrainY) {
      let lo = prevT;
      let hi = t;
      for (let it = 0; it < 5; it++) {
        const mid = (lo + hi) * 0.5;
        const mx = originX + dx * mid;
        const my = originY + dy * mid;
        const mz = originZ + dz * mid;
        if (my <= groundHeightAtXZ(mx, mz) + 0.08) hi = mid;
        else lo = mid;
      }
      if (hi < best.distance) {
        const hx = originX + dx * hi;
        const hy = originY + dy * hi;
        const hz = originZ + dz * hi;
        const hL = groundHeightAtXZ(hx - 0.5, hz);
        const hR = groundHeightAtXZ(hx + 0.5, hz);
        const hD = groundHeightAtXZ(hx, hz - 0.5);
        const hU = groundHeightAtXZ(hx, hz + 0.5);
        const tnx = hL - hR;
        const tny = 1.0;
        const tnz = hD - hU;
        const tLen = Math.hypot(tnx, tny, tnz) || 1;
        best = {
          kind: 'ground',
          distance: hi,
          x: hx,
          y: hy,
          z: hz,
          nx: tnx / tLen,
          ny: tny / tLen,
          nz: tnz / tLen,
        };
      }
      break;
    }
    prevT = t;
  }

  // 3. Oriented 3D vehicle bounding boxes
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (ignoreVehicleId && v.id === ignoreVehicleId) continue;
    const vx = lngToX(v.lng);
    const vz = latToZ(v.lat);
    const vDist = Math.hypot(vx - originX, vz - originZ);
    if (vDist > best.distance + v.lengthM) continue;

    const vgy = groundHeightAtXZ(vx, vz) + 0.14;
    const cosH = Math.cos(v.heading);
    const sinH = Math.sin(v.heading);

    // Transform ray into vehicle chassis frame: +X = forward, +Z = right, +Y = up
    const rx0 = originX - vx;
    const ry0 = originY - vgy;
    const rz0 = originZ - vz;
    const lOx = rx0 * cosH + rz0 * sinH;
    const lOz = -rx0 * sinH + rz0 * cosH;
    const lDx = dx * cosH + dz * sinH;
    const lDz = -dx * sinH + dz * cosH;

    const vehHeight = v.kind === 'chiva' ? 2.7 : v.kind === 'moto' ? 1.2 : v.kind === 'suv' ? 1.85 : 1.52;
    const res = intersectRayAabb3D(
      lOx,
      ry0,
      lOz,
      lDx,
      dy,
      lDz,
      -v.lengthM * 0.5,
      v.lengthM * 0.5,
      0.16,
      vehHeight,
      -v.widthM * 0.5,
      v.widthM * 0.5,
      best.distance
    );

    if (res && res.t < best.distance) {
      const lx = lOx + lDx * res.t;
      const ly = ry0 + dy * res.t;
      const lz = lOz + lDz * res.t;
      const worldNx = res.nx * cosH - res.nz * sinH;
      const worldNz = res.nx * sinH + res.nz * cosH;
      best = {
        kind: 'vehicle',
        distance: res.t,
        x: originX + dx * res.t,
        y: originY + dy * res.t,
        z: originZ + dz * res.t,
        nx: worldNx,
        ny: res.ny,
        nz: worldNz,
        targetId: v.id,
        localX: lx,
        localY: ly,
        localZ: lz,
        localNx: res.nx,
        localNy: res.ny,
        localNz: res.nz,
      };
    }
  }

  // 4. Pedestrians (standing capsules/cylinders)
  for (let i = 0; i < peds.length; i++) {
    const p = peds[i];
    if (p.state === 'ko') continue;
    const px = lngToX(p.lng);
    const pz = latToZ(p.lat);
    if (Math.hypot(px - originX, pz - originZ) > best.distance + 1.5) continue;

    const pgy = groundHeightAtXZ(px, pz) + 0.14;
    const res = intersectRayVerticalCylinder(
      originX,
      originY,
      originZ,
      dx,
      dy,
      dz,
      px,
      pz,
      0.46,
      pgy,
      pgy + 1.72,
      best.distance
    );
    if (res && res.t < best.distance) {
      const hy = originY + dy * res.t;
      best = {
        kind: 'ped',
        distance: res.t,
        x: originX + dx * res.t,
        y: hy,
        z: originZ + dz * res.t,
        nx: res.nx,
        ny: res.ny,
        nz: res.nz,
        targetId: p.id,
        isHeadshot: hy >= pgy + 1.32,
      };
    }
  }

  return best;
}

export interface WeaponShotOutcome {
  hit: WeaponRayHit;
  hitPed: Pedestrian | null;
  hitVehicle: Vehicle | null;
  pedKilled: boolean;
  alertedPedCount: number;
  wantedTriggered: boolean;
}

/**
 * Applies damage, vehicle denting, pedestrian panic bubbles, and police wanted alerts
 * resulting from a weapon raycast shot.
 */
export function applyWeaponShotImpact(
  hit: WeaponRayHit,
  shooterOriginX: number,
  shooterOriginZ: number,
  player: PlayerState,
  vehicles: Vehicle[],
  peds: Pedestrian[],
  rng: () => number = Math.random
): WeaponShotOutcome {
  let hitPed: Pedestrian | null = null;
  let hitVehicle: Vehicle | null = null;
  let pedKilled = false;
  let alertedPedCount = 0;
  let wantedTriggered = false;

  const shotLat = player.lat;
  const shotLng = player.lng;

  if (hit.kind === 'ped' && hit.targetId) {
    const ped = peds.find((p) => p.id === hit.targetId) ?? null;
    if (ped) {
      hitPed = ped;
      const dmg = hit.isHeadshot ? 110 : 48;
      const curHp = ped.hp ?? (ped.role === 'police' ? 130 : 100);
      const nextHp = Math.max(0, curHp - dmg);
      ped.hp = nextHp;
      ped.hitFlash = 1;

      if (nextHp <= 0) {
        pedKilled = true;
        ped.state = 'ko';
        ped.koTimer = 45;
        ped.panicTimer = 0;
        ped.dialogueText = null;
      } else {
        ped.state = 'flee';
        ped.panicTimer = 14;
        ped.panicOriginX = shooterOriginX;
        ped.panicOriginZ = shooterOriginZ;
        const pool = ped.role === 'police' ? POLICE_SHOT_QUOTES : PANIC_SHOT_QUOTES;
        ped.dialogueText = pool[Math.floor(rng() * pool.length) % pool.length];
        ped.dialogueTimer = 10;
      }

      const stars = ped.role === 'police' ? 2 : 1;
      triggerCrimeAlert(player, shotLat, shotLng, stars, stars);
      wantedTriggered = true;
    }
  } else if (hit.kind === 'vehicle' && hit.targetId) {
    const veh = vehicles.find((v) => v.id === hit.targetId) ?? null;
    if (veh) {
      hitVehicle = veh;
      veh.hp = Math.max(0, veh.hp - 16);
      veh.hitFlash = 1;
      if (hit.localX !== undefined) {
        if (hit.localX > veh.lengthM * 0.18) veh.frontDamage = Math.min(1, veh.frontDamage + 0.14);
        else if (hit.localX < -veh.lengthM * 0.18) veh.rearDamage = Math.min(1, veh.rearDamage + 0.14);
        else veh.sideDamage = Math.min(1, veh.sideDamage + 0.14);
      }
      if (veh.occupiedBy === 'npc') {
        veh.aiWaitTimer = 0;
        if (veh.kind === 'police') {
          veh.sirenOn = true;
          triggerCrimeAlert(player, shotLat, shotLng, 2, 2);
        } else {
          veh.speed = Math.min(veh.maxSpeed, Math.max(veh.speed, veh.maxSpeed * 0.72));
          triggerCrimeAlert(player, shotLat, shotLng, 1, 1);
        }
        wantedTriggered = true;
      }
    }
  }

  // Gunshot panic wave: nearby pedestrians scream, drop calm chatter, and sprint away!
  const panicCenterX = hit.kind !== 'none' ? hit.x : shooterOriginX;
  const panicCenterZ = hit.kind !== 'none' ? hit.z : shooterOriginZ;
  const panicRadiusSq = 38 * 38;
  let witnessSaw = false;

  for (let i = 0; i < peds.length; i++) {
    const p = peds[i];
    if (p.state === 'ko' || p === hitPed) continue;
    const px = lngToX(p.lng);
    const pz = latToZ(p.lat);
    const d1Sq = (px - shooterOriginX) ** 2 + (pz - shooterOriginZ) ** 2;
    const d2Sq = (px - panicCenterX) ** 2 + (pz - panicCenterZ) ** 2;
    if (Math.min(d1Sq, d2Sq) <= panicRadiusSq) {
      alertedPedCount++;
      if (p.role === 'police') {
        witnessSaw = true;
      }
      if (Math.min(d1Sq, d2Sq) <= 22 * 22) {
        witnessSaw = true;
      }
      p.state = 'flee';
      p.panicTimer = Math.max(p.panicTimer ?? 0, 10.5);
      p.panicOriginX = shooterOriginX;
      p.panicOriginZ = shooterOriginZ;
      if ((p.panicTimer ?? 0) <= 10.6 || !p.dialogueText || p.dialogueText === p.calmQuote) {
        const pool = p.role === 'police' ? POLICE_SHOT_QUOTES : PANIC_WITNESS_QUOTES;
        p.dialogueText = pool[(i + Math.floor(rng() * pool.length)) % pool.length];
        p.dialogueTimer = 9;
      }
    }
  }

  // Firing in public near witnesses triggers 1 wanted star
  if (!wantedTriggered && witnessSaw && player.wantedLevel === 0) {
    triggerCrimeAlert(player, shotLat, shotLng, 1, 1);
    wantedTriggered = true;
  }

  return {
    hit,
    hitPed,
    hitVehicle,
    pedKilled,
    alertedPedCount,
    wantedTriggered,
  };
}
