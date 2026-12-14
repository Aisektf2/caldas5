import {
  CALDAS_ROAD_NODES,
  CALDAS_URBAN_BOUNDS,
  clampToBounds,
  findPursuitRoadNodeChain,
  getRightLaneOffsetForSegment,
  getRoadNodeById,
  getRoadSegmentBetween,
  getSurfaceAtXZ,
  getTerrainSlopeXZ,
  haversineMeters,
  isInsideParquePlazaXZ,
  isNearAnyRoadXZ,
  isOnAsphaltRoadXZ,
  latLngToMetersXZ,
  latToZ,
  lngToX,
  metersXZToLatLng,
  projectToSidewalkXZ,
  queryStaticCollidersNear,
  xToLng,
  zToLat,
} from './geo';
import { getSignalStateAt, isSignalizedNode, mustStopForSignal } from './trafficSignals';
import type {
  InputSnapshot,
  Pedestrian,
  PlayerState,
  RoadNode,
  StaticCollider,
  UrbanBounds,
  Vehicle,
} from './types';

export type PolicePursuitRole =
  | 'direct'
  | 'intercept_ahead'
  | 'flank_left'
  | 'flank_right'
  | 'rear_left'
  | 'rear_right';

const POLICE_PURSUIT_ROLES: PolicePursuitRole[] = [
  'direct',
  'intercept_ahead',
  'flank_left',
  'flank_right',
  'rear_left',
  'rear_right',
];

/**
 * Gives newly spawned police an initial speed advantage when closing distance (> 38m),
 * then applies a subtle close-range slowdown once near the player (<= 42m) plus
 * a top-speed escape advantage so evading pursuits around corners or at speed is fair.
 */
export function computePolicePursuitSpeedCap(
  policeMaxSpeed: number,
  playerSpeed: number,
  playerVehicleMaxSpeed: number | null,
  catchupActive = false,
  distToPlayerM = Infinity
): number {
  const absPlayerSpeed = Math.abs(playerSpeed);
  if (catchupActive && distToPlayerM > 34) {
    // Aggressive chase surge: dispatched patrols close the gap rapidly
    return Math.min(policeMaxSpeed * 1.22, Math.max(policeMaxSpeed * 1.12, absPlayerSpeed + 8.5));
  }

  let cap = policeMaxSpeed;
  if (playerVehicleMaxSpeed !== null && playerVehicleMaxSpeed > 1) {
    const ratio = absPlayerSpeed / playerVehicleMaxSpeed;
    if (ratio > 0.84) {
      const u = Math.min(1, Math.max(0, (ratio - 0.84) / 0.1));
      const advantageT = u * u * (3 - 2 * u);
      const reducedCap = Math.max(
        15,
        Math.min(policeMaxSpeed * 0.87, absPlayerSpeed * 0.89 - 0.8)
      );
      cap = policeMaxSpeed + (reducedCap - policeMaxSpeed) * advantageT;
    }
  }

  // Subtle close-range speed reduction only very close (<= 34m) so patrols still pressure & ram aggressively
  if (Number.isFinite(distToPlayerM) && distToPlayerM <= 34) {
    const closeU = Math.min(1, Math.max(0, (34 - distToPlayerM) / 24));
    const closeT = closeU * closeU * (3 - 2 * closeU);
    let closeCap = policeMaxSpeed * (1 - 0.08 * closeT);
    if (absPlayerSpeed >= 10) {
      closeCap = Math.min(closeCap, Math.max(14, absPlayerSpeed * (1.06 - 0.08 * closeT)));
    }
    cap = Math.min(cap, closeCap);
  }

  return cap;
}

/**
 * Projects a distinct tactical interception or flanking point in world (x, z)
 * so police squads split across parallel streets instead of following one trail.
 */
export function getPoliceTacticalTargetXZ(
  role: PolicePursuitRole,
  playerX: number,
  playerZ: number,
  playerHeading: number,
  playerSpeed: number
): { x: number; z: number } {
  if (role === 'direct') {
    return { x: playerX, z: playerZ };
  }
  const fwdX = Math.cos(playerHeading);
  const fwdZ = Math.sin(playerHeading);
  const rightX = -fwdZ;
  const rightZ = fwdX;
  const aheadDist = Math.min(95, Math.max(38, 36 + Math.abs(playerSpeed) * 1.6));

  switch (role) {
    case 'intercept_ahead':
      return {
        x: playerX + fwdX * aheadDist,
        z: playerZ + fwdZ * aheadDist,
      };
    case 'flank_left':
      return {
        x: playerX + fwdX * (aheadDist * 0.35) - rightX * 68,
        z: playerZ + fwdZ * (aheadDist * 0.35) - rightZ * 68,
      };
    case 'flank_right':
      return {
        x: playerX + fwdX * (aheadDist * 0.35) + rightX * 68,
        z: playerZ + fwdZ * (aheadDist * 0.35) + rightZ * 68,
      };
    case 'rear_left':
      return {
        x: playerX - fwdX * 48 - rightX * 64,
        z: playerZ - fwdZ * 48 - rightZ * 64,
      };
    case 'rear_right':
      return {
        x: playerX - fwdX * 48 + rightX * 64,
        z: playerZ - fwdZ * 48 + rightZ * 64,
      };
  }
}

// Pre-allocated scratch buffers & zero-GC spatial hash grids for hot simulation loops
const _colRes = { dx: 0, dz: 0, hit: false };
const _pushPtRes = { x: 0, z: 0, hit: false };
const _pushVehRes = { x: 0, z: 0, hit: false, normalX: 0, normalZ: 0 };

const GRID_HASH_SIZE = 256;
const GRID_HASH_MASK = GRID_HASH_SIZE - 1;
const VEH_CELL_SIZE = 22;
const PED_CELL_SIZE = 10;

let _vehXBuf = new Float64Array(64);
let _vehZBuf = new Float64Array(64);
let _vehCellX = new Int32Array(64);
let _vehCellZ = new Int32Array(64);
let _vehGridNext = new Int32Array(64);
const _vehGridHead = new Int32Array(GRID_HASH_SIZE);

let _pedXBuf = new Float64Array(96);
let _pedZBuf = new Float64Array(96);
let _pedCellX = new Int32Array(96);
let _pedCellZ = new Int32Array(96);
let _pedGridNext = new Int32Array(96);
const _pedGridHead = new Int32Array(GRID_HASH_SIZE);

function hashGridCell(cx: number, cz: number): number {
  return ((Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663)) & GRID_HASH_MASK);
}

function ensureVehBuffers(n: number): void {
  if (_vehXBuf.length < n) {
    const cap = n * 2;
    _vehXBuf = new Float64Array(cap);
    _vehZBuf = new Float64Array(cap);
    _vehCellX = new Int32Array(cap);
    _vehCellZ = new Int32Array(cap);
    _vehGridNext = new Int32Array(cap);
  }
}

function ensurePedBuffers(n: number): void {
  if (_pedXBuf.length < n) {
    const cap = n * 2;
    _pedXBuf = new Float64Array(cap);
    _pedZBuf = new Float64Array(cap);
    _pedCellX = new Int32Array(cap);
    _pedCellZ = new Int32Array(cap);
    _pedGridNext = new Int32Array(cap);
  }
}

function rebuildVehGrid(vCount: number): void {
  _vehGridHead.fill(-1);
  for (let i = 0; i < vCount; i++) {
    const cx = Math.floor(_vehXBuf[i] / VEH_CELL_SIZE);
    const cz = Math.floor(_vehZBuf[i] / VEH_CELL_SIZE);
    _vehCellX[i] = cx;
    _vehCellZ[i] = cz;
    const h = hashGridCell(cx, cz);
    _vehGridNext[i] = _vehGridHead[h];
    _vehGridHead[h] = i;
  }
}

function rebuildPedGrid(pCount: number): void {
  _pedGridHead.fill(-1);
  for (let i = 0; i < pCount; i++) {
    const cx = Math.floor(_pedXBuf[i] / PED_CELL_SIZE);
    const cz = Math.floor(_pedZBuf[i] / PED_CELL_SIZE);
    _pedCellX[i] = cx;
    _pedCellZ[i] = cz;
    const h = hashGridCell(cx, cz);
    _pedGridNext[i] = _pedGridHead[h];
    _pedGridHead[h] = i;
  }
}

export function normalizeAngle(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function resolveCircleAgainstColliderInPlace(
  x: number,
  z: number,
  radius: number,
  col: StaticCollider
): boolean {
  if (col.kind === 'circle') {
    const vx = x - col.x;
    const vz = z - col.z;
    const minDist = col.radius + radius;
    const distSq = vx * vx + vz * vz;
    if (distSq < minDist * minDist) {
      if (distSq < 1e-8) {
        _colRes.dx = minDist;
        _colRes.dz = 0;
        _colRes.hit = true;
        return true;
      }
      const dist = Math.sqrt(distSq);
      const push = minDist - dist;
      _colRes.dx = (vx / dist) * push;
      _colRes.dz = (vz / dist) * push;
      _colRes.hit = true;
      return true;
    }
    return false;
  }

  if (col.kind === 'poly') {
    // Fast bounding circle reject
    const bdx = x - col.x;
    const bdz = z - col.z;
    const maxR = col.radius + radius;
    if (bdx * bdx + bdz * bdz >= maxR * maxR) return false;

    const pts = col.pts;
    const n = pts.length;
    let minDistSq = Infinity;
    let bestCx = x;
    let bestCz = z;
    let inside = false;

    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = pts[j][0];
      const az = pts[j][1];
      const bx = pts[i][0];
      const bz = pts[i][1];

      // Ray-cast point-in-polygon parity test
      if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) {
        inside = !inside;
      }

      // Closest point on edge a -> b
      const ex = bx - ax;
      const ez = bz - az;
      const lenSq = ex * ex + ez * ez;
      let t = 0;
      if (lenSq > 1e-6) {
        t = ((x - ax) * ex + (z - az) * ez) / lenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
      }
      const cx = ax + t * ex;
      const cz = az + t * ez;
      const dx = x - cx;
      const dz = z - cz;
      const dSq = dx * dx + dz * dz;
      if (dSq < minDistSq) {
        minDistSq = dSq;
        bestCx = cx;
        bestCz = cz;
      }
    }

    if (!inside && minDistSq >= radius * radius) {
      return false;
    }

    const dist = Math.sqrt(minDistSq);
    if (inside) {
      // Push outward past nearest edge
      if (dist > 1e-5) {
        const push = dist + radius;
        _colRes.dx = ((bestCx - x) / dist) * push;
        _colRes.dz = ((bestCz - z) / dist) * push;
      } else {
        const ox = x - col.x;
        const oz = z - col.z;
        const oLen = Math.hypot(ox, oz) || 1;
        _colRes.dx = (ox / oLen) * radius;
        _colRes.dz = (oz / oLen) * radius;
      }
      _colRes.hit = true;
      return true;
    }

    if (dist > 1e-5) {
      const push = radius - dist;
      _colRes.dx = ((x - bestCx) / dist) * push;
      _colRes.dz = ((z - bestCz) / dist) * push;
    } else {
      const ox = x - col.x;
      const oz = z - col.z;
      const oLen = Math.hypot(ox, oz) || 1;
      _colRes.dx = (ox / oLen) * radius;
      _colRes.dz = (oz / oLen) * radius;
    }
    _colRes.hit = true;
    return true;
  }

  // Exact circle-vs-AABB resolution (smooth corner sliding, zero snagging!)
  const minX = col.x - col.halfW;
  const maxX = col.x + col.halfW;
  const minZ = col.z - col.halfD;
  const maxZ = col.z + col.halfD;
  const closestX = x < minX ? minX : x > maxX ? maxX : x;
  const closestZ = z < minZ ? minZ : z > maxZ ? maxZ : z;
  const vx = x - closestX;
  const vz = z - closestZ;
  const distSq = vx * vx + vz * vz;

  if (distSq >= radius * radius) {
    return false;
  }

  if (distSq > 0.00001) {
    const dist = Math.sqrt(distSq);
    const push = radius - dist;
    _colRes.dx = (vx / dist) * push;
    _colRes.dz = (vz / dist) * push;
    _colRes.hit = true;
    return true;
  }

  // Center is inside box: push out along shallowest axis
  const penLeft = x - minX + radius;
  const penRight = maxX - x + radius;
  const penTop = z - minZ + radius;
  const penBottom = maxZ - z + radius;
  const minPen = Math.min(penLeft, penRight, penTop, penBottom);
  if (minPen === penLeft) {
    _colRes.dx = -penLeft;
    _colRes.dz = 0;
  } else if (minPen === penRight) {
    _colRes.dx = penRight;
    _colRes.dz = 0;
  } else if (minPen === penTop) {
    _colRes.dx = 0;
    _colRes.dz = -penTop;
  } else {
    _colRes.dx = 0;
    _colRes.dz = penBottom;
  }
  _colRes.hit = true;
  return true;
}

function pushPointOutOfWorldInPlace(x: number, z: number, radius: number): void {
  let outX = x;
  let outZ = z;
  let hit = false;

  const nearby = queryStaticCollidersNear(outX, outZ, radius + 2.5);
  const len = nearby.length;
  if (len > 0) {
    for (let pass = 0; pass < 2; pass++) {
      let any = false;
      for (let i = 0; i < len; i++) {
        if (resolveCircleAgainstColliderInPlace(outX, outZ, radius, nearby[i])) {
          outX += _colRes.dx;
          outZ += _colRes.dz;
          hit = true;
          any = true;
        }
      }
      if (!any) break;
    }
  }

  _pushPtRes.x = outX;
  _pushPtRes.z = outZ;
  _pushPtRes.hit = hit;
}

export function pushPointOutOfWorld(
  x: number,
  z: number,
  radius: number
): { x: number; z: number; hit: boolean } {
  pushPointOutOfWorldInPlace(x, z, radius);
  return { x: _pushPtRes.x, z: _pushPtRes.z, hit: _pushPtRes.hit };
}

/**
 * Oriented 3-sphere vehicle hull collision (front bumper, center, rear bumper)
 * so long vehicles (taxis, SUVs, chivas) NEVER clip their nose or tail into buildings or props.
 */
function pushVehicleOutOfWorldInPlace(
  x: number,
  z: number,
  heading: number,
  lengthM: number,
  widthM: number
): void {
  let outX = x;
  let outZ = z;
  let hit = false;
  let totalNx = 0;
  let totalNz = 0;

  const sphereR = Math.max(0.45, widthM * 0.48);
  const halfSpan = Math.max(0, lengthM * 0.5 - sphereR);
  const fx = Math.cos(heading);
  const fz = Math.sin(heading);
  const useThree = halfSpan > 0.25;

  const nearby = queryStaticCollidersNear(outX, outZ, lengthM * 0.65 + 2.0);
  const len = nearby.length;
  if (len > 0) {
    for (let pass = 0; pass < 2; pass++) {
      let any = false;
      const sphereCount = useThree ? 3 : 1;
      for (let s = 0; s < sphereCount; s++) {
        const off = useThree ? (s === 0 ? -halfSpan : s === 1 ? 0 : halfSpan) : 0;
        const sx = outX + fx * off;
        const sz = outZ + fz * off;
        for (let i = 0; i < len; i++) {
          if (resolveCircleAgainstColliderInPlace(sx, sz, sphereR, nearby[i])) {
            outX += _colRes.dx;
            outZ += _colRes.dz;
            totalNx += _colRes.dx;
            totalNz += _colRes.dz;
            hit = true;
            any = true;
          }
        }
      }
      if (!any) break;
    }
  }

  const nLen = Math.hypot(totalNx, totalNz);
  _pushVehRes.x = outX;
  _pushVehRes.z = outZ;
  _pushVehRes.hit = hit;
  _pushVehRes.normalX = nLen > 0.0001 ? totalNx / nLen : 0;
  _pushVehRes.normalZ = nLen > 0.0001 ? totalNz / nLen : 0;
}

export function stepPlayerOnFoot(
  player: PlayerState,
  input: InputSnapshot,
  dt: number,
  bounds: UrbanBounds,
  camYaw: number,
  callbacks?: {
    onJump?: () => void;
    onLand?: () => void;
  }
): void {
  if (player.hitFlash > 0) {
    player.hitFlash = Math.max(0, player.hitFlash - dt * 3.5);
  }

  let vertY = player.verticalY ?? 0;
  let vertVel = player.verticalVel ?? 0;
  const grounded = vertY <= 0.02;

  if (input.jumpJustPressed && grounded) {
    vertVel = 7.4;
    vertY = 0.025;
    player.stamina = Math.max(0, player.stamina - 6);
    callbacks?.onJump?.();
  }

  if (vertY > 0 || vertVel > 0) {
    vertVel -= 22.0 * dt;
    vertY += vertVel * dt;
    if (vertY <= 0) {
      if (vertVel < -3.8) {
        callbacks?.onLand?.();
      }
      vertY = 0;
      vertVel = 0;
    }
  }
  player.verticalY = vertY;
  player.verticalVel = vertVel;

  const digitalFwd = (input.up ? 1 : 0) - (input.down ? 1 : 0);
  const digitalStrafe = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  const analogFwd = -(input.analogMoveY ?? 0);
  const analogStrafe = input.analogMoveX ?? 0;

  const fwdInput = digitalFwd !== 0 ? digitalFwd : analogFwd;
  const strafeInput = digitalStrafe !== 0 ? digitalStrafe : analogStrafe;
  const moveMag = Math.min(1, Math.hypot(fwdInput, strafeInput));

  const hasMove = moveMag > 0.05;
  const sprintWanted = input.sprint ?? input.sprintOrBrake;
  const sprinting = hasMove && moveMag > 0.45 && sprintWanted && player.stamina > 4;

  if (sprinting && grounded) {
    player.stamina = Math.max(0, player.stamina - dt * 22);
  } else if (!sprinting) {
    player.stamina = Math.min(100, player.stamina + dt * 18);
  }

  const targetSpeed = !hasMove ? 0 : (sprinting ? 7.8 : 4.5) * moveMag;
  const speedRate = grounded ? (hasMove ? 13.5 : 17.0) : 5.5;
  player.speed += (targetSpeed - player.speed) * Math.min(1, dt * speedRate);

  if (hasMove) {
    const fwdX = Math.cos(camYaw);
    const fwdZ = Math.sin(camYaw);
    const rightX = -fwdZ;
    const rightZ = fwdX;

    let moveX = fwdX * fwdInput + rightX * strafeInput;
    let moveZ = fwdZ * fwdInput + rightZ * strafeInput;
    const len = Math.hypot(moveX, moveZ) || 1;
    moveX /= len;
    moveZ /= len;

    const desiredHeading = Math.atan2(moveZ, moveX);
    const diff = normalizeAngle(desiredHeading - player.heading);
    player.heading = normalizeAngle(player.heading + diff * Math.min(1, dt * (grounded ? 15 : 8)));

    const nextX = lngToX(player.lng) + moveX * player.speed * dt;
    const nextZ = latToZ(player.lat) + moveZ * player.speed * dt;
    pushPointOutOfWorldInPlace(nextX, nextZ, 0.58);
    const nLat = zToLat(_pushPtRes.z);
    const nLng = xToLng(_pushPtRes.x);
    player.lat = nLat < bounds.south ? bounds.south : nLat > bounds.north ? bounds.north : nLat;
    player.lng = nLng < bounds.west ? bounds.west : nLng > bounds.east ? bounds.east : nLng;
    if (grounded) {
      player.walkPhase += dt * (sprinting ? 14.5 : 9.2 * Math.max(0.45, moveMag));
    }
  } else {
    player.walkPhase *= Math.exp(-9 * dt);
  }
}

export function stepVehiclePhysics(
  v: Vehicle,
  throttle: number,
  steer: number,
  handbrake: boolean,
  gripMultiplier: number,
  dt: number,
  bounds: UrbanBounds,
  onSkid?: (lat: number, lng: number) => void,
  onCrash?: (lat: number, lng: number, severity: number) => void
): void {
  if (v.hitFlash > 0) v.hitFlash = Math.max(0, v.hitFlash - dt * 4);

  const curX = lngToX(v.lng);
  const curZ = latToZ(v.lat);
  const surface = getSurfaceAtXZ(curX, curZ);
  const onAsphalt =
    surface === 'asphalt_smooth' || surface === 'asphalt_urban' || surface === 'asphalt_rough';
  const surfaceGrip = onAsphalt
    ? 1.0
    : surface === 'cobblestone'
    ? 0.94
    : surface === 'grass'
    ? v.kind === 'suv' || v.kind === 'moto'
      ? 0.9
      : 0.8
    : v.kind === 'suv' || v.kind === 'moto'
    ? 0.88
    : 0.76;
  const effGrip = gripMultiplier * surfaceGrip;

  const prevSpeed = v.speed;
  const absSpeed = Math.abs(v.speed);
  const speedNorm = Math.min(1, absSpeed / Math.max(12, v.maxSpeed));

  // Speed-sensitive steering geometry: agile at low speed, stable and progressive at high speed
  const maxSteerAngle = 0.54 * (1 - 0.42 * speedNorm * speedNorm);
  const targetSteer = steer * maxSteerAngle;
  const steerLerpRate = Math.abs(steer) < 0.05 ? 14.0 : 10.5;
  v.steerAngle += (targetSteer - v.steerAngle) * Math.min(1, dt * steerLerpRate);

  // Longitudinal engine torque, aero drag, slope gravity, and GTA-style brake-before-reverse
  const slope = getTerrainSlopeXZ(curX, curZ, v.heading);
  const slopeAccel = -Math.sin(slope.pitch) * 6.5;

  v.braking = false;
  v.reversing = false;
  v.handbraking = handbrake;

  const fwdNorm = Math.max(0, v.speed / Math.max(1, v.maxSpeed));
  const torqueCurve = 1.26 - 0.52 * fwdNorm * fwdNorm;
  const aeroDrag = 0.00046 * v.speed * absSpeed;

  if (handbrake) {
    v.braking = true;
    const hbDecel = (11.5 + v.accel * 0.48) * effGrip;
    if (absSpeed <= hbDecel * dt) {
      v.speed = 0;
    } else {
      v.speed -= Math.sign(v.speed) * hbDecel * dt;
    }
  } else if (throttle > 0) {
    if (v.speed < -0.5) {
      v.braking = true;
      v.speed += v.accel * 2.4 * throttle * dt;
    } else {
      v.speed += (v.accel * torqueCurve * throttle - aeroDrag + slopeAccel) * dt;
    }
  } else if (throttle < 0) {
    if (v.speed > 0.75) {
      // Service braking first (brake lights flare without jumping directly into reverse)
      v.braking = true;
      v.speed += (v.accel * 2.55 * effGrip * throttle - aeroDrag + slopeAccel) * dt;
      if (v.speed < 0) v.speed = 0;
    } else {
      v.reversing = true;
      v.speed += (v.accel * 0.62 * throttle - aeroDrag + slopeAccel) * dt;
    }
  } else {
    // Natural coasting: rolling resistance + aerodynamic drag + gravity on slopes
    v.speed += (slopeAccel - aeroDrag) * dt;
    v.speed *= Math.exp(-0.92 * dt);
    if (Math.abs(v.speed) < 0.08 && Math.abs(v.lateralSpeed) < 0.08 && Math.abs(slopeAccel) < 0.25) {
      v.speed = 0;
    }
  }

  v.speed = Math.max(-v.maxSpeed * 0.36, Math.min(v.maxSpeed, v.speed));

  // Simulated 5-speed gearbox & engine RPM for audio/HUD feedback
  if (v.speed < -0.25) {
    v.gear = 0;
    v.rpmNorm = Math.min(1, 0.22 + (Math.abs(v.speed) / (v.maxSpeed * 0.36)) * 0.65);
  } else {
    const ratio = Math.max(0, Math.min(0.999, v.speed / Math.max(1, v.maxSpeed)));
    const gear = Math.min(5, Math.floor(ratio * 4.99) + 1);
    const gearLow = (gear - 1) / 5;
    const gearSpan = 1 / 5;
    const inGearRatio = Math.max(0, Math.min(1, (ratio - gearLow) / gearSpan));
    v.gear = gear;
    v.rpmNorm = Math.min(1, 0.2 + inGearRatio * 0.76 + (throttle > 0 ? 0.08 : 0));
  }

  // Steering yaw rate with handbrake oversteer & counter-steer drift control
  const lowSpeedFactor = Math.min(1, Math.max(absSpeed, Math.abs(v.lateralSpeed) * 0.5) / 5.0);
  const reverseSign = v.speed >= -0.15 ? 1 : -1;
  const steerNorm = v.steerAngle / 0.54;
  const handbrakeYawMult = handbrake && absSpeed > 3.5 ? 1.38 : 1.0;
  const counterSteerBoost =
    Math.abs(v.lateralSpeed) > 2.2 && steerNorm * v.lateralSpeed < 0 ? 1.18 : 1.0;
  const yawRate =
    steerNorm *
    v.turnRate *
    lowSpeedFactor *
    reverseSign *
    handbrakeYawMult *
    counterSteerBoost *
    (0.68 + 0.32 * effGrip);

  // Transform world velocity vector into rotated vehicle frame (true drift inertia!)
  const oldFwdX = Math.cos(v.heading);
  const oldFwdZ = Math.sin(v.heading);
  const oldRightX = -oldFwdZ;
  const oldRightZ = oldFwdX;
  const worldVx = oldFwdX * v.speed + oldRightX * v.lateralSpeed;
  const worldVz = oldFwdZ * v.speed + oldRightZ * v.lateralSpeed;

  v.heading = normalizeAngle(v.heading + yawRate * dt);

  const fwdX = Math.cos(v.heading);
  const fwdZ = Math.sin(v.heading);
  const rightX = -fwdZ;
  const rightZ = fwdX;

  v.speed = worldVx * fwdX + worldVz * fwdZ;
  v.lateralSpeed = worldVx * rightX + worldVz * rightZ;

  // Lateral tire friction force (grippy on tarmac, smooth controlled slides on handbrake/rain/offroad)
  const maxLatAccel = (handbrake ? 5.6 : 22.5) * effGrip;
  const desiredLatDrop = v.lateralSpeed * (1 - Math.exp(-(handbrake ? 2.8 : 11.5) * effGrip * dt));
  const clampedLatDrop = Math.max(-maxLatAccel * dt, Math.min(maxLatAccel * dt, desiredLatDrop));
  v.lateralSpeed -= clampedLatDrop;

  // Tire slip scrubs a touch of forward energy
  const slipScrub = Math.min(0.45, Math.abs(v.lateralSpeed) * 0.018);
  v.speed *= Math.exp(-slipScrub * dt);

  // 2nd-order suspension pitch, roll, and bump bounce
  const longAccel = (v.speed - prevSpeed) / Math.max(0.005, dt);
  const targetPitch = Math.max(-0.14, Math.min(0.14, -longAccel * 0.0045));
  v.pitchImpulse += (targetPitch - v.pitchImpulse) * Math.min(1, dt * 11);

  const latG = yawRate * v.speed;
  const targetRoll =
    v.kind === 'moto'
      ? Math.max(-0.44, Math.min(0.44, -steerNorm * Math.min(1, absSpeed / 12) * 0.48))
      : Math.max(-0.16, Math.min(0.16, latG * 0.0052 + v.lateralSpeed * 0.012));
  v.rollAngle = (v.rollAngle ?? 0) + (targetRoll - (v.rollAngle ?? 0)) * Math.min(1, dt * 11);

  let suspOffset = v.suspOffset ?? 0;
  let suspVel = v.suspVel ?? 0;
  if (absSpeed > 3.2) {
    if (surface === 'offroad') {
      suspVel += (Math.sin(curX * 1.9 + curZ * 2.3) * 0.42) * dt * 13;
    } else if (surface === 'grass') {
      suspVel += (Math.sin(curX * 1.5 + curZ * 1.8) * 0.28) * dt * 11;
    } else if (surface === 'cobblestone') {
      suspVel += (Math.sin(curX * 3.4 + curZ * 3.4) * 0.12) * dt * 12;
    }
  }
  const springForce = -135 * suspOffset - 15 * suspVel;
  suspVel += springForce * dt;
  suspOffset = Math.max(-0.16, Math.min(0.16, suspOffset + suspVel * dt));
  v.suspOffset = suspOffset;
  v.suspVel = suspVel;

  // Dual rear tire skid marks during handbrake or high lateral slip
  if (onSkid && absSpeed > 6.5 && (handbrake || Math.abs(v.lateralSpeed) > 2.8)) {
    if (Math.random() < 0.72) {
      const rearOffset = -v.lengthM * 0.34;
      const trackSide = v.kind === 'moto' ? 0 : (Math.random() < 0.5 ? -1 : 1) * (v.widthM * 0.36);
      const skX = curX + fwdX * rearOffset + rightX * trackSide;
      const skZ = curZ + fwdZ * rearOffset + rightZ * trackSide;
      onSkid(zToLat(skZ), xToLng(skX));
    }
  }

  const rawX = curX + (fwdX * v.speed + rightX * v.lateralSpeed) * dt;
  const rawZ = curZ + (fwdZ * v.speed + rightZ * v.lateralSpeed) * dt;

  pushVehicleOutOfWorldInPlace(rawX, rawZ, v.heading, v.lengthM, v.widthM);

  if (_pushVehRes.hit) {
    const velX = fwdX * v.speed + rightX * v.lateralSpeed;
    const velZ = fwdZ * v.speed + rightZ * v.lateralSpeed;
    const nx = _pushVehRes.normalX;
    const nz = _pushVehRes.normalZ;
    const intoWallSpeed = Math.max(0, -(velX * nx + velZ * nz));

    if (intoWallSpeed > 6.5) {
      const sev = Math.min(1, intoWallSpeed / v.maxSpeed);
      v.hp = Math.max(0, v.hp - sev * 18);
      v.frontDamage = Math.min(1, v.frontDamage + sev * 0.35);
      v.hitFlash = 1;
      v.suspVel = (v.suspVel ?? 0) + 1.15 * sev;
      // Bounce along normal while retaining some tangential slide
      const tangVx = velX + intoWallSpeed * nx;
      const tangVz = velZ + intoWallSpeed * nz;
      const postVx = tangVx * 0.65 + nx * intoWallSpeed * 0.24;
      const postVz = tangVz * 0.65 + nz * intoWallSpeed * 0.24;
      v.speed = postVx * fwdX + postVz * fwdZ;
      v.lateralSpeed = postVx * rightX + postVz * rightZ;
      onCrash?.(v.lat, v.lng, sev);
    } else {
      // Smooth wall slide: shed inward normal velocity cleanly while preserving tangential speed
      const postVx = velX + intoWallSpeed * nx * 1.05;
      const postVz = velZ + intoWallSpeed * nz * 1.05;
      v.speed = (postVx * fwdX + postVz * fwdZ) * 0.94;
      v.lateralSpeed = (postVx * rightX + postVz * rightZ) * 0.55;
    }
  }

  const rawLat = zToLat(_pushVehRes.z);
  const rawLng = xToLng(_pushVehRes.x);
  const clampedLat = rawLat < bounds.south ? bounds.south : rawLat > bounds.north ? bounds.north : rawLat;
  const clampedLng = rawLng < bounds.west ? bounds.west : rawLng > bounds.east ? bounds.east : rawLng;
  if (
    clampedLat === bounds.north ||
    clampedLat === bounds.south ||
    clampedLng === bounds.west ||
    clampedLng === bounds.east
  ) {
    v.speed *= 0.5;
  }
  v.lat = clampedLat;
  v.lng = clampedLng;
}

const _policeWhiskerAngles = [0.42, -0.42, 0.88, -0.88];

function isPolicePointBlocked(x: number, z: number, radius: number): boolean {
  const nearby = queryStaticCollidersNear(x, z, radius + 1.5);
  for (let i = 0; i < nearby.length; i++) {
    if (resolveCircleAgainstColliderInPlace(x, z, radius, nearby[i])) {
      return true;
    }
  }
  return false;
}

export function stepTrafficAI(
  vehicles: Vehicle[],
  player: PlayerState,
  gripMultiplier: number,
  dt: number,
  timeSec = 0,
  callbacks?: {
    onNpcHonk?: (v: Vehicle, distToPlayerM: number) => void;
  },
  hijackingVehicleId?: string | null
): void {
  const playerOnFoot = player.vehicleId === null;
  const playerX = lngToX(player.lng);
  const playerZ = latToZ(player.lat);
  const vCount = vehicles.length;
  ensureVehBuffers(vCount);
  for (let i = 0; i < vCount; i++) {
    _vehXBuf[i] = lngToX(vehicles[i].lng);
    _vehZBuf[i] = latToZ(vehicles[i].lat);
  }
  rebuildVehGrid(vCount);

  const playerVeh = player.vehicleId
    ? vehicles.find((veh) => veh.id === player.vehicleId) ?? null
    : null;
  const activePursuit =
    player.wantedLevel >= 1 &&
    player.wantedState === 'active' &&
    (player.wantedDispatchLeft ?? 0) <= 0;

  // Coordinate separate street routes across active police units with staggered replanning
  if (activePursuit) {
    const activePoliceIndices: number[] = [];
    let needsAnyReplan = false;
    for (let i = 0; i < vCount; i++) {
      const v = vehicles[i];
      if (
        v.kind === 'police' &&
        v.occupiedBy === 'npc' &&
        v.hp > 0 &&
        (!hijackingVehicleId || v.id !== hijackingVehicleId)
      ) {
        activePoliceIndices.push(i);
        v.aiPursuitRouteTimer = (v.aiPursuitRouteTimer ?? 0) - dt;
        if (!v.aiPursuitRouteIds || v.aiPursuitRouteIds.length === 0 || v.aiPursuitRouteTimer <= 0) {
          needsAnyReplan = true;
        }
      }
    }

    if (activePoliceIndices.length > 0 && needsAnyReplan) {
      activePoliceIndices.sort((aIdx, bIdx) => {
        const da = Math.hypot(_vehXBuf[aIdx] - playerX, _vehZBuf[aIdx] - playerZ);
        const db = Math.hypot(_vehXBuf[bIdx] - playerX, _vehZBuf[bIdx] - playerZ);
        return da - db;
      });

      const usedEdges = new Map<string, number>();
      const usedNodes = new Map<string, number>();
      const pSpeed = playerVeh ? Math.abs(playerVeh.speed) : player.speed;

      // Preserve edges of active patrols that do not need replanning this frame
      for (let rank = 0; rank < activePoliceIndices.length; rank++) {
        const cop = vehicles[activePoliceIndices[rank]];
        const mustReplan =
          !cop.aiPursuitRouteIds ||
          cop.aiPursuitRouteIds.length === 0 ||
          (cop.aiPursuitRouteTimer ?? 0) <= 0;
        if (mustReplan || !cop.aiPursuitRouteIds) continue;
        const ids = cop.aiPursuitRouteIds;
        for (let k = 0; k < ids.length; k++) {
          const n = getRoadNodeById(ids[k]);
          if (!n) continue;
          const nx = lngToX(n.lng);
          const nz = latToZ(n.lat);
          if (Math.hypot(nx - playerX, nz - playerZ) > 24) {
            usedNodes.set(n.id, (usedNodes.get(n.id) ?? 0) + 1);
            if (k + 1 < ids.length) {
              const nextId = ids[k + 1];
              const edgeKey = n.id < nextId ? `${n.id}__${nextId}` : `${nextId}__${n.id}`;
              usedEdges.set(edgeKey, (usedEdges.get(edgeKey) ?? 0) + 1);
            }
          }
        }
      }

      for (let rank = 0; rank < activePoliceIndices.length; rank++) {
        const cop = vehicles[activePoliceIndices[rank]];
        const copIdx = activePoliceIndices[rank];
        const mustReplan =
          !cop.aiPursuitRouteIds ||
          cop.aiPursuitRouteIds.length === 0 ||
          (cop.aiPursuitRouteTimer ?? 0) <= 0;
        if (!mustReplan) continue;

        const role = POLICE_PURSUIT_ROLES[rank % POLICE_PURSUIT_ROLES.length];
        cop.aiPursuitRole = role;
        cop.aiPursuitRouteTimer = 0.45 + (rank % 3) * 0.12;

        const targetXZ = getPoliceTacticalTargetXZ(role, playerX, playerZ, player.heading, pSpeed);
        const destLL = clampToBounds(metersXZToLatLng(targetXZ.x, targetXZ.z));
        const chain = findPursuitRoadNodeChain(cop, destLL, usedEdges, usedNodes, 120, 75);

        for (let k = 0; k < chain.length; k++) {
          const n = chain[k];
          const nx = lngToX(n.lng);
          const nz = latToZ(n.lat);
          if (Math.hypot(nx - playerX, nz - playerZ) > 24) {
            usedNodes.set(n.id, (usedNodes.get(n.id) ?? 0) + 1);
            if (k + 1 < chain.length) {
              const nextId = chain[k + 1].id;
              const edgeKey = n.id < nextId ? `${n.id}__${nextId}` : `${nextId}__${n.id}`;
              usedEdges.set(edgeKey, (usedEdges.get(edgeKey) ?? 0) + 1);
            }
          }
        }

        const routeIds = chain.map((n) => n.id);
        const copX = _vehXBuf[copIdx];
        const copZ = _vehZBuf[copIdx];
        if (routeIds.length > 1) {
          const firstN = getRoadNodeById(routeIds[0]);
          const secondN = getRoadNodeById(routeIds[1]);
          if (firstN) {
            const fdx = lngToX(firstN.lng) - copX;
            const fdz = latToZ(firstN.lat) - copZ;
            const fDist = Math.hypot(fdx, fdz);
            const copFwdX = Math.cos(cop.heading);
            const copFwdZ = Math.sin(cop.heading);
            const behindMoving =
              secondN &&
              cop.speed > 4 &&
              fdx * copFwdX + fdz * copFwdZ < -3.0 &&
              (lngToX(secondN.lng) - copX) * copFwdX + (latToZ(secondN.lat) - copZ) * copFwdZ > 1.0;
            if (fDist < 11 || behindMoving) {
              routeIds.shift();
            }
          }
        }
        cop.aiPursuitRouteIds = routeIds;
        if (routeIds.length > 0) {
          cop.aiTargetNodeId = routeIds[0];
        }
      }
    }
  }

  for (let i = 0; i < vCount; i++) {
    const v = vehicles[i];
    if (v.hitFlash > 0) v.hitFlash = Math.max(0, v.hitFlash - dt * 4);
    if ((v.aiPoliceBoostTimer ?? 0) > 0) {
      v.aiPoliceBoostTimer = Math.max(0, (v.aiPoliceBoostTimer ?? 0) - dt);
    }
    if (v.occupiedBy !== 'npc' || v.hp <= 0 || (hijackingVehicleId && v.id === hijackingVehicleId)) continue;

    const vx = _vehXBuf[i];
    const vz = _vehZBuf[i];
    const vCellX = _vehCellX[i];
    const vCellZ = _vehCellZ[i];

    // Police pursuit mode: building whiskers, stuck reverse recovery, out-of-view boost & close slowdown
    if (v.kind === 'police' && activePursuit) {
      v.sirenOn = true;
      const distToPlayer = Math.hypot(playerX - vx, playerZ - vz);

      const route = v.aiPursuitRouteIds;
      while (route && route.length > 1) {
        const wp = getRoadNodeById(route[0]);
        if (!wp) {
          route.shift();
          continue;
        }
        if (Math.hypot(lngToX(wp.lng) - vx, latToZ(wp.lat) - vz) < 11.5) {
          route.shift();
        } else {
          break;
        }
      }

      const hasDirectLos =
        distToPlayer < 24 && !isLineBlockedByBuildingXZ(vx, vz, playerX, playerZ);
      let goalX = playerX;
      let goalZ = playerZ;
      if (hasDirectLos) {
        const role = v.aiPursuitRole ?? 'direct';
        const pFwdX = Math.cos(player.heading);
        const pFwdZ = Math.sin(player.heading);
        const pRightX = -pFwdZ;
        const pRightZ = pFwdX;
        if (role === 'intercept_ahead' && distToPlayer > 7) {
          goalX = playerX + pFwdX * 8;
          goalZ = playerZ + pFwdZ * 8;
        } else if (role === 'flank_left' || role === 'rear_left') {
          goalX = playerX - pRightX * 4.5;
          goalZ = playerZ - pRightZ * 4.5;
        } else if (role === 'flank_right' || role === 'rear_right') {
          goalX = playerX + pRightX * 4.5;
          goalZ = playerZ + pRightZ * 4.5;
        }
      } else if (route && route.length > 0) {
        const wp = getRoadNodeById(route[0]);
        if (wp) {
          goalX = lngToX(wp.lng);
          goalZ = latToZ(wp.lat);
          v.aiTargetNodeId = wp.id;
        }
      }

      let targetAngle = Math.atan2(goalZ - vz, goalX - vx);

      // Gentle lateral repulsion from nearby sibling police cars via spatial grid
      const fwdX = Math.cos(v.heading);
      const fwdZ = Math.sin(v.heading);
      const rightX = -fwdZ;
      const rightZ = fwdX;
      for (let cx = vCellX - 1; cx <= vCellX + 1; cx++) {
        for (let cz = vCellZ - 1; cz <= vCellZ + 1; cz++) {
          let j = _vehGridHead[hashGridCell(cx, cz)];
          while (j !== -1) {
            if (j !== i && _vehCellX[j] === cx && _vehCellZ[j] === cz) {
              if (vehicles[j].kind === 'police' && vehicles[j].hp > 0) {
                const rx = _vehXBuf[j] - vx;
                const rz = _vehZBuf[j] - vz;
                const dSq = rx * rx + rz * rz;
                if (dSq > 0.1 && dSq < 100) {
                  const d = Math.sqrt(dSq);
                  const aheadDot = (rx * fwdX + rz * fwdZ) / d;
                  if (aheadDot > 0.15) {
                    const sideSign = rx * rightX + rz * rightZ >= 0 ? -1 : 1;
                    targetAngle = normalizeAngle(targetAngle + sideSign * 0.42 * (1 - d / 10));
                  }
                }
              }
            }
            j = _vehGridNext[j];
          }
        }
      }

      // Building corner avoidance whiskers when moving forward
      if (distToPlayer > 7.5) {
        const probeDist = Math.max(4.8, Math.min(10.5, Math.abs(v.speed) * 0.42 + 3.2));
        const probeR = v.widthM * 0.52;
        const frontBlocked = isPolicePointBlocked(
          vx + fwdX * probeDist,
          vz + fwdZ * probeDist,
          probeR
        );
        if (frontBlocked) {
          for (let wi = 0; wi < _policeWhiskerAngles.length; wi++) {
            const wAng = v.heading + _policeWhiskerAngles[wi];
            if (
              !isPolicePointBlocked(
                vx + Math.cos(wAng) * probeDist,
                vz + Math.sin(wAng) * probeDist,
                probeR
              )
            ) {
              targetAngle = normalizeAngle(wAng);
              break;
            }
          }
        }
      }

      const diff = normalizeAngle(targetAngle - v.heading);
      let steer = Math.max(-1, Math.min(1, diff * 2.45));
      const closeDistThreshold = player.vehicleId ? 4.4 : 3.4;
      let throttle =
        distToPlayer < closeDistThreshold
          ? 0.55
          : distToPlayer < 9
          ? 0.82
          : Math.abs(diff) > 0.95
          ? 0.65
          : Math.abs(diff) > 0.45
          ? 0.88
          : 1.0;

      // Stuck/reverse recovery when pinned against a building corner or curb
      if ((v.aiReverseTimer ?? 0) > 0) {
        v.aiReverseTimer = Math.max(0, (v.aiReverseTimer ?? 0) - dt);
        throttle = -0.9;
        steer = Math.abs(diff) > 0.1 ? -Math.sign(diff) : 1;
        if (v.aiReverseTimer <= 0) {
          v.aiPursuitRouteTimer = 0;
        }
      } else {
        if (throttle > 0.35 && Math.abs(v.speed) < 1.3 && distToPlayer > 8) {
          v.aiStuckTimer = (v.aiStuckTimer ?? 0) + dt;
          if (v.aiStuckTimer > 0.75) {
            v.aiReverseTimer = 0.55;
            v.aiStuckTimer = 0;
          }
        } else {
          v.aiStuckTimer = Math.max(0, (v.aiStuckTimer ?? 0) - dt * 2.2);
        }

        const boostActive = (v.aiPoliceBoostTimer ?? 0) > 0 || (player.policeCatchupLeft ?? 0) > 0;
        const catchupActive = boostActive && distToPlayer > 34;
        const policeCap = computePolicePursuitSpeedCap(
          v.maxSpeed,
          playerVeh ? playerVeh.speed : player.speed,
          playerVeh ? playerVeh.maxSpeed : null,
          catchupActive,
          distToPlayer
        );
        if (catchupActive && Math.abs(diff) < 0.75) {
          throttle = 1.0;
        }
        if (v.speed > policeCap + 0.3) {
          throttle = Math.min(throttle, 0);
        } else if (v.speed > policeCap - 3.2) {
          throttle = Math.min(throttle, Math.max(0, (policeCap - v.speed) / 3.2));
        }

        const prevMaxSpeed = v.maxSpeed;
        if (policeCap > v.maxSpeed) {
          v.maxSpeed = policeCap;
        }
        stepVehiclePhysics(v, throttle, steer, false, gripMultiplier, dt, CALDAS_URBAN_BOUNDS);
        v.maxSpeed = prevMaxSpeed;
        if (policeCap < v.maxSpeed && v.speed > policeCap) {
          v.speed = policeCap + (v.speed - policeCap) * Math.exp(-3.4 * dt);
        }
        _vehXBuf[i] = lngToX(v.lng);
        _vehZBuf[i] = latToZ(v.lat);
        continue;
      }

      stepVehiclePhysics(v, throttle, steer, false, gripMultiplier, dt, CALDAS_URBAN_BOUNDS);
      _vehXBuf[i] = lngToX(v.lng);
      _vehZBuf[i] = latToZ(v.lat);
      continue;
    }

    if (v.kind === 'police' && (player.wantedLevel === 0 || player.wantedState === 'passive')) {
      v.sirenOn = false;
      v.aiPursuitRouteIds = undefined;
      v.aiPursuitRole = undefined;
      v.aiReverseTimer = 0;
    }

    const targetNode = getRoadNodeById(v.aiTargetNodeId) ?? CALDAS_ROAD_NODES[0];
    const tx = lngToX(targetNode.lng);
    const tz = latToZ(targetNode.lat);
    const prevNode = v.aiPrevNodeId ? getRoadNodeById(v.aiPrevNodeId) : undefined;
    const seg = prevNode ? getRoadSegmentBetween(prevNode.id, targetNode.id) : undefined;
    const laneOff = getRightLaneOffsetForSegment(seg);

    let segAx = vx;
    let segAz = vz;
    let segDx = tx - vx;
    let segDz = tz - vz;
    if (prevNode && prevNode.id !== targetNode.id) {
      const pax = lngToX(prevNode.lng);
      const paz = latToZ(prevNode.lat);
      const pdx = tx - pax;
      const pdz = tz - paz;
      if (pdx * pdx + pdz * pdz > 1) {
        segAx = pax;
        segAz = paz;
        segDx = pdx;
        segDz = pdz;
      }
    }
    const segLen = Math.hypot(segDx, segDz) || 1;
    const uX = segDx / segLen;
    const uZ = segDz / segLen;
    const rightLaneX = -uZ * laneOff;
    const rightLaneZ = uX * laneOff;

    const projDist = Math.max(0, Math.min(segLen, (vx - segAx) * uX + (vz - segAz) * uZ));
    const lookAhead = Math.min(segLen, projDist + 14.0);
    const goalX = segAx + uX * lookAhead + rightLaneX;
    const goalZ = segAz + uZ * lookAhead + rightLaneZ;
    const dx = goalX - vx;
    const dz = goalZ - vz;
    const nodeDist = Math.hypot(tx - vx, tz - vz);
    const laneEndDist = Math.hypot(tx + rightLaneX - vx, tz + rightLaneZ - vz);

    if (laneEndDist < 7.5 || nodeDist < 8.5) {
      const neighbors = targetNode.neighbors;
      const nLen = neighbors.length;
      let validCount = 0;
      for (let k = 0; k < nLen; k++) {
        if (neighbors[k] !== v.aiPrevNodeId) validCount++;
      }
      let nextId = targetNode.id;
      const passivePatrolCrime =
        v.kind === 'police' &&
        player.wantedLevel >= 1 &&
        player.wantedState === 'passive' &&
        player.crimeLat !== null &&
        player.crimeLng !== null;

      if (passivePatrolCrime && validCount > 0 && Math.random() < 0.72) {
        const cX = lngToX(player.crimeLng!);
        const cZ = latToZ(player.crimeLat!);
        const curCrimeDist = Math.hypot(vx - cX, vz - cZ);
        if (curCrimeDist > 30 && curCrimeDist < 260) {
          let bestDist = Infinity;
          for (let k = 0; k < nLen; k++) {
            if (neighbors[k] === v.aiPrevNodeId) continue;
            const nb = getRoadNodeById(neighbors[k]);
            if (!nb) continue;
            const dCrime = Math.hypot(lngToX(nb.lng) - cX, latToZ(nb.lat) - cZ);
            if (dCrime < bestDist) {
              bestDist = dCrime;
              nextId = neighbors[k];
            }
          }
        }
      }

      if (nextId === targetNode.id) {
        if (validCount > 0) {
          let pick = Math.floor(Math.random() * validCount);
          for (let k = 0; k < nLen; k++) {
            if (neighbors[k] !== v.aiPrevNodeId) {
              if (pick === 0) {
                nextId = neighbors[k];
                break;
              }
              pick--;
            }
          }
        } else if (nLen > 0) {
          nextId = neighbors[Math.floor(Math.random() * nLen)];
        }
      }
      v.aiPrevNodeId = targetNode.id;
      v.aiTargetNodeId = nextId;
    }

    const desiredAngle = Math.atan2(dz, dx);
    const diff = normalizeAngle(desiredAngle - v.heading);
    v.heading = normalizeAngle(v.heading + diff * Math.min(1, dt * 4.5));
    v.steerAngle = Math.max(-0.35, Math.min(0.35, diff * 0.5));

    const fwdX = Math.cos(v.heading);
    const fwdZ = Math.sin(v.heading);
    const rightX = -fwdZ;
    const rightZ = fwdX;

    let desiredSpeed = Math.min(v.maxSpeed * 0.42, 13.0) * gripMultiplier;
    let yieldingForPlayer = false;
    let distToPlayer = Infinity;
    let stoppedForRedLight = false;

    // 1. Obey functional Caldas traffic lights at real intersections
    if (nodeDist > 9.5 && nodeDist < 21.5 && mustStopForSignal(targetNode.id, tx - vx, tz - vz, timeSec)) {
      if (nodeDist <= 13.5) {
        desiredSpeed = 0;
        stoppedForRedLight = true;
      } else {
        desiredSpeed = Math.min(desiredSpeed, (nodeDist - 11.5) * 1.4);
      }
    }

    // 2. Polite yielding for on-foot player
    if (playerOnFoot) {
      const relX = playerX - vx;
      const relZ = playerZ - vz;
      if (Math.abs(relX) < 19 && Math.abs(relZ) < 19) {
        const fwdDist = relX * fwdX + relZ * fwdZ;
        const latDist = Math.abs(relX * rightX + relZ * rightZ);
        const stopClearance = v.lengthM * 0.5 + 3.4;

        if (fwdDist > 0.5 && fwdDist < 17.5 && latDist < v.widthM * 0.5 + 1.55) {
          yieldingForPlayer = true;
          distToPlayer = Math.hypot(relX, relZ);
          if (fwdDist <= stopClearance + 1.4) {
            desiredSpeed = 0;
          } else {
            desiredSpeed = Math.min(desiredSpeed, Math.max(0, (fwdDist - stopClearance) * 1.35));
          }
        }
      }
    }

    // 3. Respect vehicles ahead in SAME direction via spatial grid (ignore oncoming left-lane traffic)
    const deadlockBypass = (v.aiStuckTimer ?? 0) > 4.2;
    for (let cx = vCellX - 1; cx <= vCellX + 1; cx++) {
      for (let cz = vCellZ - 1; cz <= vCellZ + 1; cz++) {
        let j = _vehGridHead[hashGridCell(cx, cz)];
        while (j !== -1) {
          if (j !== i && _vehCellX[j] === cx && _vehCellZ[j] === cz) {
            const relX = _vehXBuf[j] - vx;
            const relZ = _vehZBuf[j] - vz;
            if (relX <= 20 && relX >= -20 && relZ <= 20 && relZ >= -20) {
              const fwdDist = relX * fwdX + relZ * fwdZ;
              const other = vehicles[j];
              const minGap = (v.lengthM + other.lengthM) * 0.5 + (deadlockBypass ? 1.4 : 3.2);
              if (fwdDist > 0 && fwdDist < minGap + 8.5) {
                const signedLat = relX * rightX + relZ * rightZ;
                const latDist = Math.abs(signedLat);
                const otherFwdX = Math.cos(other.heading);
                const otherFwdZ = Math.sin(other.heading);
                const alignDot = otherFwdX * fwdX + otherFwdZ * fwdZ;
                const isOncomingOppositeLane =
                  alignDot <= -0.45 &&
                  Math.abs(other.speed) >= 1.5 &&
                  (signedLat < -0.5 || latDist >= (v.widthM + other.widthM) * 0.28);

                if (!isOncomingOppositeLane && latDist < (v.widthM + other.widthM) * 0.48 + 0.5) {
                  if (fwdDist <= minGap) {
                    desiredSpeed = 0;
                  } else {
                    desiredSpeed = Math.min(desiredSpeed, Math.max(0, (fwdDist - minGap) * 1.4));
                  }
                }
              }
            }
          }
          j = _vehGridNext[j];
        }
      }
    }

    if (!stoppedForRedLight && !yieldingForPlayer && desiredSpeed < 0.6 && Math.abs(v.speed) < 0.7) {
      v.aiStuckTimer = (v.aiStuckTimer ?? 0) + dt;
    } else {
      v.aiStuckTimer = Math.max(0, (v.aiStuckTimer ?? 0) - dt * 2);
    }

    if (yieldingForPlayer) {
      v.aiWaitTimer -= dt;
      if (v.aiWaitTimer <= 0 && v.speed < 3.5) {
        v.aiWaitTimer = 1.45 + Math.random() * 0.75;
        callbacks?.onNpcHonk?.(v, distToPlayer);
      }
    } else {
      v.aiWaitTimer = Math.min(v.aiWaitTimer, 0.35);
    }

    const brakeRate = desiredSpeed < v.speed ? 9.5 : 3.5;
    v.speed += (desiredSpeed - v.speed) * Math.min(1, dt * brakeRate);
    if (desiredSpeed === 0 && Math.abs(v.speed) < 0.15) {
      v.speed = 0;
    }

    if (v.speed !== 0) {
      const rawX = vx + fwdX * v.speed * dt;
      const rawZ = vz + fwdZ * v.speed * dt;
      pushVehicleOutOfWorldInPlace(rawX, rawZ, v.heading, v.lengthM, v.widthM);
      v.lat = zToLat(_pushVehRes.z);
      v.lng = xToLng(_pushVehRes.x);
      _vehXBuf[i] = _pushVehRes.x;
      _vehZBuf[i] = _pushVehRes.z;
    }
  }
}

function isPedProbeBlocked(
  qx: number,
  qz: number,
  selfIdx: number,
  peds: Pedestrian[],
  vehicles: Vehicle[],
  playerOnFoot: boolean,
  playerX: number,
  playerZ: number
): boolean {
  const nearby = queryStaticCollidersNear(qx, qz, 1.35);
  for (let i = 0; i < nearby.length; i++) {
    if (resolveCircleAgainstColliderInPlace(qx, qz, 0.5, nearby[i])) {
      return true;
    }
  }
  if (playerOnFoot) {
    const pdx = qx - playerX;
    const pdz = qz - playerZ;
    if (pdx * pdx + pdz * pdz < 0.85 * 0.85) return true;
  }

  const pCellX = Math.floor(qx / PED_CELL_SIZE);
  const pCellZ = Math.floor(qz / PED_CELL_SIZE);
  for (let cx = pCellX - 1; cx <= pCellX + 1; cx++) {
    for (let cz = pCellZ - 1; cz <= pCellZ + 1; cz++) {
      let j = _pedGridHead[hashGridCell(cx, cz)];
      while (j !== -1) {
        if (j !== selfIdx && _pedCellX[j] === cx && _pedCellZ[j] === cz && peds[j].state !== 'ko') {
          const dx = qx - _pedXBuf[j];
          const dz = qz - _pedZBuf[j];
          if (dx <= 1.1 && dx >= -1.1 && dz <= 1.1 && dz >= -1.1 && dx * dx + dz * dz < 0.82 * 0.82) {
            return true;
          }
        }
        j = _pedGridNext[j];
      }
    }
  }

  const vCellX = Math.floor(qx / VEH_CELL_SIZE);
  const vCellZ = Math.floor(qz / VEH_CELL_SIZE);
  for (let cx = vCellX - 1; cx <= vCellX + 1; cx++) {
    for (let cz = vCellZ - 1; cz <= vCellZ + 1; cz++) {
      let i = _vehGridHead[hashGridCell(cx, cz)];
      while (i !== -1) {
        if (_vehCellX[i] === cx && _vehCellZ[i] === cz) {
          const v = vehicles[i];
          if (Math.abs(v.speed) <= 6.0) {
            const dx = qx - _vehXBuf[i];
            const dz = qz - _vehZBuf[i];
            if (dx <= 5.5 && dx >= -5.5 && dz <= 5.5 && dz >= -5.5) {
              const fx = Math.cos(v.heading);
              const fz = Math.sin(v.heading);
              const localF = dx * fx + dz * fz;
              const localR = dx * -fz + dz * fx;
              if (Math.abs(localF) < v.lengthM * 0.5 + 0.5 && Math.abs(localR) < v.widthM * 0.5 + 0.5) {
                return true;
              }
            }
          }
        }
        i = _vehGridNext[i];
      }
    }
  }
  return false;
}

const AVOID_OFFSETS = [0, 0.45, -0.45, 0.9, -0.9, 1.35, -1.35, 1.85, -1.85, 2.45, -2.45, Math.PI];
const AVOID_OFFSETS_DISTANT = [0, 0.78, -0.78];

function steerPedAroundObstacles(
  px: number,
  pz: number,
  desiredAngle: number,
  selfIdx: number,
  peds: Pedestrian[],
  vehicles: Vehicle[],
  playerOnFoot: boolean,
  playerX: number,
  playerZ: number,
  farLod = false
): number {
  const offsets = farLod ? AVOID_OFFSETS_DISTANT : AVOID_OFFSETS;
  for (let a = 0; a < offsets.length; a++) {
    const ang = desiredAngle + offsets[a];
    const cx = Math.cos(ang);
    const cz = Math.sin(ang);
    const blockedNear = isPedProbeBlocked(
      px + cx * 1.15,
      pz + cz * 1.15,
      selfIdx,
      peds,
      vehicles,
      playerOnFoot,
      playerX,
      playerZ
    );
    if (blockedNear) continue;
    if (farLod) {
      return normalizeAngle(ang);
    }
    const blockedFar = isPedProbeBlocked(
      px + cx * 2.15,
      pz + cz * 2.15,
      selfIdx,
      peds,
      vehicles,
      playerOnFoot,
      playerX,
      playerZ
    );
    if (!blockedFar) {
      return normalizeAngle(ang);
    }
  }
  return normalizeAngle(desiredAngle + Math.PI * 0.75);
}

export function stepPedestrians(
  peds: Pedestrian[],
  player: PlayerState,
  vehicles: Vehicle[],
  dt: number,
  timeSec = 0
): void {
  const vCount = vehicles.length;
  const pCount = peds.length;
  ensureVehBuffers(vCount);
  ensurePedBuffers(pCount);

  let fastCount = 0;
  for (let i = 0; i < vCount; i++) {
    const v = vehicles[i];
    _vehXBuf[i] = lngToX(v.lng);
    _vehZBuf[i] = latToZ(v.lat);
    if (Math.abs(v.speed) >= 9) {
      fastCount++;
    }
  }
  for (let p = 0; p < pCount; p++) {
    _pedXBuf[p] = lngToX(peds[p].lng);
    _pedZBuf[p] = latToZ(peds[p].lat);
  }
  rebuildVehGrid(vCount);
  rebuildPedGrid(pCount);

  const playerOnFoot = player.vehicleId === null;
  const playerX = lngToX(player.lng);
  const playerZ = latToZ(player.lat);

  const bSouth = CALDAS_URBAN_BOUNDS.south;
  const bNorth = CALDAS_URBAN_BOUNDS.north;
  const bWest = CALDAS_URBAN_BOUNDS.west;
  const bEast = CALDAS_URBAN_BOUNDS.east;

  for (let p = 0; p < pCount; p++) {
    const ped = peds[p];
    if (ped.hitFlash > 0) ped.hitFlash = Math.max(0, ped.hitFlash - dt * 3.5);
    if ((ped.crossingCooldown ?? 0) > 0) {
      ped.crossingCooldown = Math.max(0, (ped.crossingCooldown ?? 0) - dt);
    }

    if ((ped.panicTimer ?? 0) > 0) {
      ped.panicTimer = Math.max(0, (ped.panicTimer ?? 0) - dt);
      if (ped.panicTimer <= 0 && ped.calmQuote !== undefined) {
        ped.dialogueText = ped.calmQuote ?? null;
      }
    }

    if (ped.state === 'ko') {
      ped.koTimer -= dt;
      if (ped.koTimer <= 0 && (ped.hp ?? 100) > 0) {
        ped.state = 'walk';
      }
      continue;
    }

    const px = _pedXBuf[p];
    const pz = _pedZBuf[p];
    const farSimLod = (px - playerX) * (px - playerX) + (pz - playerZ) * (pz - playerZ) > 75 * 75;
    let threatVecX = 0;
    let threatVecZ = 0;

    if ((ped.panicTimer ?? 0) > 0) {
      const ox = ped.panicOriginX ?? playerX;
      const oz = ped.panicOriginZ ?? playerZ;
      const dx = px - ox;
      const dz = pz - oz;
      const d = Math.hypot(dx, dz) || 1;
      threatVecX += dx / d;
      threatVecZ += dz / d;
    }

    if (fastCount > 0) {
      const vcx = Math.floor(px / VEH_CELL_SIZE);
      const vcz = Math.floor(pz / VEH_CELL_SIZE);
      for (let cx = vcx - 1; cx <= vcx + 1; cx++) {
        for (let cz = vcz - 1; cz <= vcz + 1; cz++) {
          let i = _vehGridHead[hashGridCell(cx, cz)];
          while (i !== -1) {
            if (_vehCellX[i] === cx && _vehCellZ[i] === cz && Math.abs(vehicles[i].speed) >= 9) {
              const dx = px - _vehXBuf[i];
              const dz = pz - _vehZBuf[i];
              if (dx <= 14 && dx >= -14 && dz <= 14 && dz >= -14) {
                const dSq = dx * dx + dz * dz;
                if (dSq < 196 && dSq > 0.01) {
                  const invD = 1 / Math.sqrt(dSq);
                  threatVecX += dx * invD;
                  threatVecZ += dz * invD;
                }
              }
            }
            i = _vehGridNext[i];
          }
        }
      }
    }

    if (threatVecX !== 0 || threatVecZ !== 0) {
      ped.state = 'flee';
      ped.isCrossing = false;
      ped.waitAtSignal = false;
      const fleeAngle = steerPedAroundObstacles(
        px,
        pz,
        Math.atan2(threatVecZ, threatVecX),
        p,
        peds,
        vehicles,
        playerOnFoot,
        playerX,
        playerZ,
        false
      );
      ped.heading = fleeAngle;
      const fleeSpeed = (ped.panicTimer ?? 0) > 0 ? 5.3 : 4.6;
      const nx = px + Math.cos(ped.heading) * fleeSpeed * dt;
      const nz = pz + Math.sin(ped.heading) * fleeSpeed * dt;
      pushPointOutOfWorldInPlace(nx, nz, 0.48);
      const nLat = zToLat(_pushPtRes.z);
      const nLng = xToLng(_pushPtRes.x);
      ped.lat = nLat < bSouth ? bSouth : nLat > bNorth ? bNorth : nLat;
      ped.lng = nLng < bWest ? bWest : nLng > bEast ? bEast : nLng;
      _pedXBuf[p] = _pushPtRes.x;
      _pedZBuf[p] = _pushPtRes.z;
      ped.walkPhase += dt * 13;
      continue;
    }

    ped.state = 'walk';

    let nx = px;
    let nz = pz;
    let movedStep = false;

    if (ped.targetNodeId === 'plaza') {
      const rad = Math.hypot(px, pz) || 1;
      const tangX = -pz / rad;
      const tangZ = px / rad;
      const radialCorrection = (14.5 - rad) * 0.25;
      const dirX = tangX + (px / rad) * radialCorrection;
      const dirZ = tangZ + (pz / rad) * radialCorrection;
      const targetAngle = steerPedAroundObstacles(
        px,
        pz,
        Math.atan2(dirZ, dirX),
        p,
        peds,
        vehicles,
        playerOnFoot,
        playerX,
        playerZ,
        farSimLod
      );
      const diff = normalizeAngle(targetAngle - ped.heading);
      ped.heading = normalizeAngle(ped.heading + diff * Math.min(1, dt * 5.5));
      nx = px + Math.cos(ped.heading) * ped.speed * dt;
      nz = pz + Math.sin(ped.heading) * ped.speed * dt;
      if (nx > 19.5) nx = 19.5;
      if (nx < -19.5) nx = -19.5;
      if (nz > 20.5) nz = 20.5;
      if (nz < -20.5) nz = -20.5;
      movedStep = true;
    } else {
      const targetNode = getRoadNodeById(ped.targetNodeId) ?? CALDAS_ROAD_NODES[0];
      const tx = lngToX(targetNode.lng);
      const tz = latToZ(targetNode.lat);
      const prevNode = ped.prevNodeId ? getRoadNodeById(ped.prevNodeId) : undefined;
      const seg = prevNode ? getRoadSegmentBetween(prevNode.id, targetNode.id) : undefined;

      let side: 1 | -1 = ped.sidewalkSide ?? 1;
      let offX = 0;
      let offZ = 0;
      let segDirX = 1;
      let segDirZ = 0;
      if (seg && seg.roadClass !== 5) {
        const svx = seg.bx - seg.ax;
        const svz = seg.bz - seg.az;
        const sLen = Math.hypot(svx, svz) || 1;
        segDirX = svx / sLen;
        segDirZ = svz / sLen;
        const nX = -segDirZ;
        const nZ = segDirX;
        const swOffset = seg.widthM * 0.5 + 1.38;
        offX = nX * swOffset * side;
        offZ = nZ * swOffset * side;
      } else {
        const vx = tx - px;
        const vz = tz - pz;
        const vLen = Math.hypot(vx, vz) || 1;
        segDirX = vx / vLen;
        segDirZ = vz / vLen;
        offX = (-segDirZ) * 4.9 * side;
        offZ = segDirX * 4.9 * side;
      }

      // Signalized intersection crosswalk logic: cross to opposite sidewalk when street light is RED for cars
      const nodeCenterDistSq = (tx - px) * (tx - px) + (tz - pz) * (tz - pz);
      if (
        !ped.isCrossing &&
        isSignalizedNode(targetNode.id) &&
        nodeCenterDistSq < 64 &&
        (ped.crossingCooldown ?? 0) <= 0
      ) {
        const sig = getSignalStateAt(targetNode.id, timeSec);
        const roadIsNS = Math.abs(segDirZ) >= Math.abs(segDirX);
        const streetVehiclesStopped = roadIsNS ? sig.ns === 'red' : sig.ew === 'red';
        const wantsCross = ped.waitAtSignal || (ped.id.charCodeAt(ped.id.length - 1) % 3 !== 0);
        if (wantsCross) {
          if (streetVehiclesStopped) {
            const curNormalX = -segDirZ;
            const curNormalZ = segDirX;
            const swOffMag = seg && seg.roadClass !== 5 ? seg.widthM * 0.5 + 1.38 : 4.9;
            const actualSide: 1 | -1 =
              (px - tx) * curNormalX + (pz - tz) * curNormalZ >= 0 ? 1 : -1;
            side = actualSide === 1 ? -1 : 1;
            ped.sidewalkSide = side;
            ped.isCrossing = true;
            ped.waitAtSignal = false;
            ped.crossingCooldown = 14;
            offX = curNormalX * swOffMag * side;
            offZ = curNormalZ * swOffMag * side;
          } else if (nodeCenterDistSq < 46) {
            ped.waitAtSignal = true;
          }
        }
      }

      const goalX = tx + offX;
      const goalZ = tz + offZ;
      const dx = goalX - px;
      const dz = goalZ - pz;
      const distSq = dx * dx + dz * dz;

      if (ped.isCrossing && distSq < 9.5) {
        ped.isCrossing = false;
      }

      if (ped.waitAtSignal) {
        // Check again if light turned red while waiting at the crosswalk curb
        if (isSignalizedNode(targetNode.id)) {
          const sig = getSignalStateAt(targetNode.id, timeSec);
          const roadIsNS = Math.abs(segDirZ) >= Math.abs(segDirX);
          if (roadIsNS ? sig.ns === 'red' : sig.ew === 'red') {
            side = side === 1 ? -1 : 1;
            ped.sidewalkSide = side;
            ped.isCrossing = true;
            ped.waitAtSignal = false;
            ped.crossingCooldown = 14;
          }
        } else {
          ped.waitAtSignal = false;
        }
      }

      if (!ped.waitAtSignal) {
        if (distSq < 18 && !ped.isCrossing) {
          const neighbors = targetNode.neighbors;
          let nextId = targetNode.id;
          if (neighbors.length > 0) {
            let nonBackCount = 0;
            for (let k = 0; k < neighbors.length; k++) {
              if (neighbors[k] !== ped.prevNodeId) nonBackCount++;
            }
            if (nonBackCount > 0) {
              let pick = Math.floor(Math.random() * nonBackCount);
              for (let k = 0; k < neighbors.length; k++) {
                if (neighbors[k] !== ped.prevNodeId) {
                  if (pick === 0) {
                    nextId = neighbors[k];
                    break;
                  }
                  pick--;
                }
              }
            } else {
              nextId = neighbors[Math.floor(Math.random() * neighbors.length)];
            }
          }
          ped.prevNodeId = targetNode.id;
          ped.targetNodeId = nextId;
          const newSeg = getRoadSegmentBetween(targetNode.id, nextId);
          if (newSeg && newSeg.roadClass !== 5) {
            const nvx = newSeg.bx - newSeg.ax;
            const nvz = newSeg.bz - newSeg.az;
            const nLen = Math.hypot(nvx, nvz) || 1;
            const nX = -nvz / nLen;
            const nZ = nvx / nLen;
            const signed = (px - tx) * nX + (pz - tz) * nZ;
            side = signed >= 0 ? 1 : -1;
            ped.sidewalkSide = side;
          }
        }

        const rawDesiredAngle = Math.atan2(dz, dx);
        const steeredAngle = steerPedAroundObstacles(
          px,
          pz,
          rawDesiredAngle,
          p,
          peds,
          vehicles,
          playerOnFoot,
          playerX,
          playerZ,
          farSimLod && !ped.isCrossing && !ped.waitAtSignal
        );
        const diff = normalizeAngle(steeredAngle - ped.heading);
        ped.heading = normalizeAngle(ped.heading + diff * Math.min(1, dt * 6.5));

        nx = px + Math.cos(ped.heading) * ped.speed * dt;
        nz = pz + Math.sin(ped.heading) * ped.speed * dt;
        movedStep = true;

        // Keep walking street pedestrians off drivable asphalt unless actively crossing a red-light crosswalk
        const nextNodeDistSq = (tx - nx) * (tx - nx) + (tz - nz) * (tz - nz);
        if (
          !ped.isCrossing &&
          nextNodeDistSq > 42 &&
          !isInsideParquePlazaXZ(nx, nz) &&
          isOnAsphaltRoadXZ(nx, nz, 0.15)
        ) {
          const sw = projectToSidewalkXZ(nx, nz, side);
          const pull = Math.min(1, dt * 6.5);
          nx += (sw.x - nx) * pull;
          nz += (sw.z - nz) * pull;
          ped.sidewalkSide = sw.side;
        }
      }
    }

    pushPointOutOfWorldInPlace(nx, nz, 0.48);
    const nLat = zToLat(_pushPtRes.z);
    const nLng = xToLng(_pushPtRes.x);
    ped.lat = nLat < bSouth ? bSouth : nLat > bNorth ? bNorth : nLat;
    ped.lng = nLng < bWest ? bWest : nLng > bEast ? bEast : nLng;
    _pedXBuf[p] = _pushPtRes.x;
    _pedZBuf[p] = _pushPtRes.z;
    if (movedStep) {
      ped.walkPhase += dt * (ped.speed * 4.2);
    }
  }
}

export function resolveCollisions(
  vehicles: Vehicle[],
  player: PlayerState,
  peds: Pedestrian[],
  _dt: number,
  callbacks?: {
    onCrash?: (lat: number, lng: number, severity: number, involvesPlayer: boolean) => void;
    onPedHit?: (ped: Pedestrian, involvesPlayer: boolean) => void;
  },
  skipVehicleId?: string | null
): void {
  const playerOnFoot = player.vehicleId === null;
  let playerX = playerOnFoot ? lngToX(player.lng) : 0;
  let playerZ = playerOnFoot ? latToZ(player.lat) : 0;

  const vCount = vehicles.length;
  const pCount = peds.length;
  ensureVehBuffers(vCount);
  ensurePedBuffers(pCount);

  for (let i = 0; i < vCount; i++) {
    _vehXBuf[i] = lngToX(vehicles[i].lng);
    _vehZBuf[i] = latToZ(vehicles[i].lat);
  }
  for (let p = 0; p < pCount; p++) {
    _pedXBuf[p] = lngToX(peds[p].lng);
    _pedZBuf[p] = latToZ(peds[p].lat);
  }
  rebuildVehGrid(vCount);
  rebuildPedGrid(pCount);

  const bSouth = CALDAS_URBAN_BOUNDS.south;
  const bNorth = CALDAS_URBAN_BOUNDS.north;
  const bWest = CALDAS_URBAN_BOUNDS.west;
  const bEast = CALDAS_URBAN_BOUNDS.east;

  for (let i = 0; i < vCount; i++) {
    const a = vehicles[i];
    const ax = _vehXBuf[i];
    const az = _vehZBuf[i];

    // Solid vehicle vs on-foot player separation
    if (playerOnFoot && a.id !== skipVehicleId) {
      const dx = playerX - ax;
      const dz = playerZ - az;
      if (Math.abs(dx) < 6 && Math.abs(dz) < 6) {
        const fx = Math.cos(a.heading);
        const fz = Math.sin(a.heading);
        const rx = -fz;
        const rz = fx;
        const localF = dx * fx + dz * fz;
        const localR = dx * rx + dz * rz;
        const halfL = a.lengthM * 0.5 + 0.45;
        const halfW = a.widthM * 0.5 + 0.45;

        if (Math.abs(localF) < halfL && Math.abs(localR) < halfW) {
          const penF = halfL - Math.abs(localF);
          const penR = halfW - Math.abs(localR);
          let pushX = 0;
          let pushZ = 0;
          if (penR < penF) {
            const s = localR >= 0 ? 1 : -1;
            pushX = rx * s * penR;
            pushZ = rz * s * penR;
          } else {
            const s = localF >= 0 ? 1 : -1;
            pushX = fx * s * penF;
            pushZ = fz * s * penF;
          }
          pushPointOutOfWorldInPlace(playerX + pushX, playerZ + pushZ, 0.52);
          const nLat = zToLat(_pushPtRes.z);
          const nLng = xToLng(_pushPtRes.x);
          player.lat = nLat < bSouth ? bSouth : nLat > bNorth ? bNorth : nLat;
          player.lng = nLng < bWest ? bWest : nLng > bEast ? bEast : nLng;
          playerX = _pushPtRes.x;
          playerZ = _pushPtRes.z;

          if (a.kind === 'police' && player.wantedLevel > 0 && Math.abs(a.speed) > 8.0) {
            player.hp = Math.max(0, player.hp - 12);
            player.hitFlash = 1;
            a.speed *= 0.4;
            callbacks?.onCrash?.(player.lat, player.lng, 0.45, true);
          }
        }
      }
    }

    // Vehicle vs Vehicle (spatial grid query + building push-out after separation)
    const vcx = _vehCellX[i];
    const vcz = _vehCellZ[i];
    for (let cx = vcx - 1; cx <= vcx + 1; cx++) {
      for (let cz = vcz - 1; cz <= vcz + 1; cz++) {
        let j = _vehGridHead[hashGridCell(cx, cz)];
        while (j !== -1) {
          if (j > i && _vehCellX[j] === cx && _vehCellZ[j] === cz) {
            const curAx = _vehXBuf[i];
            const curAz = _vehZBuf[i];
            const dx = _vehXBuf[j] - curAx;
            const dz = _vehZBuf[j] - curAz;
            if (dx <= 6 && dx >= -6 && dz <= 6 && dz >= -6) {
              const b = vehicles[j];
              const minSep = (a.widthM + b.widthM) * 0.55 + 0.35;
              const distSq = dx * dx + dz * dz;

              if (distSq < minSep * minSep && distSq > 1e-6) {
                const dist = Math.sqrt(distSq);
                const nx = dx / dist;
                const nz = dz / dist;
                const overlap = minSep - dist;
                const totalMass = a.mass + b.mass;
                const ratioA = b.mass / totalMass;
                const ratioB = a.mass / totalMass;

                const rawAx = curAx - nx * overlap * ratioA;
                const rawAz = curAz - nz * overlap * ratioA;
                const rawBx = _vehXBuf[j] + nx * overlap * ratioB;
                const rawBz = _vehZBuf[j] + nz * overlap * ratioB;

                pushVehicleOutOfWorldInPlace(rawAx, rawAz, a.heading, a.lengthM, a.widthM);
                a.lat = zToLat(_pushVehRes.z);
                a.lng = xToLng(_pushVehRes.x);
                _vehXBuf[i] = _pushVehRes.x;
                _vehZBuf[i] = _pushVehRes.z;

                pushVehicleOutOfWorldInPlace(rawBx, rawBz, b.heading, b.lengthM, b.widthM);
                b.lat = zToLat(_pushVehRes.z);
                b.lng = xToLng(_pushVehRes.x);
                _vehXBuf[j] = _pushVehRes.x;
                _vehZBuf[j] = _pushVehRes.z;

                const aFwdX = Math.cos(a.heading);
                const aFwdZ = Math.sin(a.heading);
                const aRightX = -aFwdZ;
                const aRightZ = aFwdX;
                const bFwdX = Math.cos(b.heading);
                const bFwdZ = Math.sin(b.heading);
                const bRightX = -bFwdZ;
                const bRightZ = bFwdX;

                const vAx = aFwdX * a.speed + aRightX * a.lateralSpeed;
                const vAz = aFwdZ * a.speed + aRightZ * a.lateralSpeed;
                const vBx = bFwdX * b.speed + bRightX * b.lateralSpeed;
                const vBz = bFwdZ * b.speed + bRightZ * b.lateralSpeed;

                const relVn = (vAx - vBx) * nx + (vAz - vBz) * nz;
                if (relVn > 0) {
                  const restitution = 0.28;
                  const jImp = ((1 + restitution) * relVn) / (1 / a.mass + 1 / b.mass);
                  const postAx = vAx - (jImp / a.mass) * nx;
                  const postAz = vAz - (jImp / a.mass) * nz;
                  const postBx = vBx + (jImp / b.mass) * nx;
                  const postBz = vBz + (jImp / b.mass) * nz;

                  a.speed = postAx * aFwdX + postAz * aFwdZ;
                  a.lateralSpeed = postAx * aRightX + postAz * aRightZ;
                  b.speed = postBx * bFwdX + postBz * bFwdZ;
                  b.lateralSpeed = postBx * bRightX + postBz * bRightZ;

                  const aTorque = (aFwdX * nz - aFwdZ * nx) * Math.min(0.28, (jImp / a.mass) * 0.015);
                  const bTorque = -(bFwdX * nz - bFwdZ * nx) * Math.min(0.28, (jImp / b.mass) * 0.015);
                  a.heading = normalizeAngle(a.heading + aTorque);
                  b.heading = normalizeAngle(b.heading + bTorque);
                }

                const relSpeed = Math.max(0, relVn) + Math.abs(a.speed - b.speed) * 0.25;
                if (relSpeed > 7.5) {
                  const sev = Math.min(1, relSpeed / 28);
                  a.hp = Math.max(0, a.hp - sev * 16 * ratioA);
                  b.hp = Math.max(0, b.hp - sev * 16 * ratioB);
                  a.frontDamage = Math.min(1, a.frontDamage + sev * 0.3);
                  b.sideDamage = Math.min(1, b.sideDamage + sev * 0.3);
                  a.hitFlash = 1;
                  b.hitFlash = 1;
                  a.suspVel = (a.suspVel ?? 0) + 0.85 * sev * ratioA;
                  b.suspVel = (b.suspVel ?? 0) + 0.85 * sev * ratioB;

                  const involvesPlayer = a.occupiedBy === 'player' || b.occupiedBy === 'player';
                  if (
                    (a.occupiedBy === 'player' && b.kind === 'police') ||
                    (b.occupiedBy === 'player' && a.kind === 'police')
                  ) {
                    triggerCrimeAlert(player, player.lat, player.lng, 1, 2);
                  }

                  callbacks?.onCrash?.((a.lat + b.lat) * 0.5, (a.lng + b.lng) * 0.5, sev, involvesPlayer);
                }
              }
            }
          }
          j = _vehGridNext[j];
        }
      }
    }

    const curAx = _vehXBuf[i];
    const curAz = _vehZBuf[i];
    const pCellX = Math.floor(curAx / PED_CELL_SIZE);
    const pCellZ = Math.floor(curAz / PED_CELL_SIZE);

    // Slow/parked vehicle vs Pedestrian solid OBB collision via spatial grid
    if (Math.abs(a.speed) <= 4.5) {
      const fx = Math.cos(a.heading);
      const fz = Math.sin(a.heading);
      const rx = -fz;
      const rz = fx;
      const halfL = a.lengthM * 0.5 + 0.42;
      const halfW = a.widthM * 0.5 + 0.42;
      for (let cx = pCellX - 1; cx <= pCellX + 1; cx++) {
        for (let cz = pCellZ - 1; cz <= pCellZ + 1; cz++) {
          let p = _pedGridHead[hashGridCell(cx, cz)];
          while (p !== -1) {
            if (_pedCellX[p] === cx && _pedCellZ[p] === cz) {
              const ped = peds[p];
              if (ped.state !== 'ko') {
                const dx = _pedXBuf[p] - curAx;
                const dz = _pedZBuf[p] - curAz;
                if (dx <= 5.5 && dx >= -5.5 && dz <= 5.5 && dz >= -5.5) {
                  const localF = dx * fx + dz * fz;
                  const localR = dx * rx + dz * rz;
                  if (Math.abs(localF) < halfL && Math.abs(localR) < halfW) {
                    const penF = halfL - Math.abs(localF);
                    const penR = halfW - Math.abs(localR);
                    let pushX = 0;
                    let pushZ = 0;
                    if (penR < penF) {
                      const s = localR >= 0 ? 1 : -1;
                      pushX = rx * s * penR;
                      pushZ = rz * s * penR;
                    } else {
                      const s = localF >= 0 ? 1 : -1;
                      pushX = fx * s * penF;
                      pushZ = fz * s * penF;
                    }
                    pushPointOutOfWorldInPlace(_pedXBuf[p] + pushX, _pedZBuf[p] + pushZ, 0.48);
                    const nLat = zToLat(_pushPtRes.z);
                    const nLng = xToLng(_pushPtRes.x);
                    ped.lat = nLat < bSouth ? bSouth : nLat > bNorth ? bNorth : nLat;
                    ped.lng = nLng < bWest ? bWest : nLng > bEast ? bEast : nLng;
                    _pedXBuf[p] = _pushPtRes.x;
                    _pedZBuf[p] = _pushPtRes.z;
                  }
                }
              }
            }
            p = _pedGridNext[p];
          }
        }
      }
    }

    // Moving vehicle vs Pedestrian via spatial grid
    if (Math.abs(a.speed) > 4.5) {
      const hitRad = Math.max(a.widthM, a.lengthM) * 0.45 + 0.5;
      const hitRadSq = hitRad * hitRad;
      for (let cx = pCellX - 1; cx <= pCellX + 1; cx++) {
        for (let cz = pCellZ - 1; cz <= pCellZ + 1; cz++) {
          let p = _pedGridHead[hashGridCell(cx, cz)];
          while (p !== -1) {
            if (_pedCellX[p] === cx && _pedCellZ[p] === cz) {
              const ped = peds[p];
              if (ped.state !== 'ko') {
                const dx = _pedXBuf[p] - curAx;
                const dz = _pedZBuf[p] - curAz;
                if (dx <= hitRad && dx >= -hitRad && dz <= hitRad && dz >= -hitRad && dx * dx + dz * dz < hitRadSq) {
                  ped.state = 'ko';
                  ped.koTimer = 6.5;
                  ped.hitFlash = 1;
                  const involvesPlayer = a.occupiedBy === 'player';
                  if (involvesPlayer) {
                    triggerCrimeAlert(player, ped.lat, ped.lng, ped.role === 'police' ? 2 : 1, 1);
                  }
                  callbacks?.onPedHit?.(ped, involvesPlayer);
                }
              }
            }
            p = _pedGridNext[p];
          }
        }
      }
    }
  }

  // Pedestrian vs Pedestrian solid circle collision box via spatial grid
  const pedMinSep = 0.85;
  const pedMinSepSq = pedMinSep * pedMinSep;
  for (let p = 0; p < pCount; p++) {
    const a = peds[p];
    if (a.state === 'ko') continue;
    const pcx = _pedCellX[p];
    const pcz = _pedCellZ[p];
    for (let cx = pcx - 1; cx <= pcx + 1; cx++) {
      for (let cz = pcz - 1; cz <= pcz + 1; cz++) {
        let q = _pedGridHead[hashGridCell(cx, cz)];
        while (q !== -1) {
          if (q > p && _pedCellX[q] === cx && _pedCellZ[q] === cz) {
            const b = peds[q];
            if (b.state !== 'ko') {
              const dx = _pedXBuf[q] - _pedXBuf[p];
              const dz = _pedZBuf[q] - _pedZBuf[p];
              if (dx <= pedMinSep && dx >= -pedMinSep && dz <= pedMinSep && dz >= -pedMinSep) {
                const dSq = dx * dx + dz * dz;
                if (dSq < pedMinSepSq) {
                  const dist = dSq > 1e-6 ? Math.sqrt(dSq) : 0;
                  const nx = dist > 1e-6 ? dx / dist : 1;
                  const nz = dist > 1e-6 ? dz / dist : 0;
                  const halfPush = (pedMinSep - dist) * 0.5;
                  pushPointOutOfWorldInPlace(_pedXBuf[p] - nx * halfPush, _pedZBuf[p] - nz * halfPush, 0.45);
                  _pedXBuf[p] = _pushPtRes.x;
                  _pedZBuf[p] = _pushPtRes.z;
                  a.lat = Math.min(bNorth, Math.max(bSouth, zToLat(_pushPtRes.z)));
                  a.lng = Math.min(bEast, Math.max(bWest, xToLng(_pushPtRes.x)));

                  pushPointOutOfWorldInPlace(_pedXBuf[q] + nx * halfPush, _pedZBuf[q] + nz * halfPush, 0.45);
                  _pedXBuf[q] = _pushPtRes.x;
                  _pedZBuf[q] = _pushPtRes.z;
                  b.lat = Math.min(bNorth, Math.max(bSouth, zToLat(_pushPtRes.z)));
                  b.lng = Math.min(bEast, Math.max(bWest, xToLng(_pushPtRes.x)));
                }
              }
            }
          }
          q = _pedGridNext[q];
        }
      }
    }

    // Pedestrian vs On-foot Player solid collision box
    if (playerOnFoot) {
      const dx = playerX - _pedXBuf[p];
      const dz = playerZ - _pedZBuf[p];
      const minP = 0.92;
      const dSq = dx * dx + dz * dz;
      if (dSq < minP * minP) {
        const dist = dSq > 1e-6 ? Math.sqrt(dSq) : 0;
        const nx = dist > 1e-6 ? dx / dist : 1;
        const nz = dist > 1e-6 ? dz / dist : 0;
        const halfPush = (minP - dist) * 0.5;
        pushPointOutOfWorldInPlace(_pedXBuf[p] - nx * halfPush, _pedZBuf[p] - nz * halfPush, 0.45);
        _pedXBuf[p] = _pushPtRes.x;
        _pedZBuf[p] = _pushPtRes.z;
        a.lat = Math.min(bNorth, Math.max(bSouth, zToLat(_pushPtRes.z)));
        a.lng = Math.min(bEast, Math.max(bWest, xToLng(_pushPtRes.x)));

        pushPointOutOfWorldInPlace(playerX + nx * halfPush, playerZ + nz * halfPush, 0.52);
        playerX = _pushPtRes.x;
        playerZ = _pushPtRes.z;
        player.lat = Math.min(bNorth, Math.max(bSouth, zToLat(_pushPtRes.z)));
        player.lng = Math.min(bEast, Math.max(bWest, xToLng(_pushPtRes.x)));
      }
    }
  }
}

export function findNearestStealableVehicle(
  lat: number,
  lng: number,
  vehicles: Vehicle[]
): Vehicle | null {
  let best: Vehicle | null = null;
  let bestDistSq = 6.2 * 6.2;
  const px = lngToX(lng);
  const pz = latToZ(lat);
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.hp <= 0 || v.occupiedBy === 'player') continue;
    const dx = lngToX(v.lng) - px;
    if (dx > 6.2 || dx < -6.2) continue;
    const dz = latToZ(v.lat) - pz;
    if (dz > 6.2 || dz < -6.2) continue;
    const dSq = dx * dx + dz * dz;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      best = v;
    }
  }
  return best;
}

export function hijackVehicle(
  player: PlayerState,
  vehicle: Vehicle,
  _peds: Pedestrian[],
  callbacks?: { onHijack?: (v: Vehicle, hadDriver: boolean) => void }
): boolean {
  if (vehicle.hp <= 0) return false;
  const hadDriver = vehicle.occupiedBy === 'npc';

  vehicle.occupiedBy = 'player';
  player.vehicleId = vehicle.id;
  player.lat = vehicle.lat;
  player.lng = vehicle.lng;
  player.heading = vehicle.heading;

  if (hadDriver) {
    const wantedBump = vehicle.kind === 'police' ? 2 : 1;
    triggerCrimeAlert(player, vehicle.lat, vehicle.lng, wantedBump, 1);
  }
  if (vehicle.kind === 'police') {
    vehicle.sirenOn = true;
  }

  callbacks?.onHijack?.(vehicle, hadDriver);
  return true;
}

export function exitVehicle(player: PlayerState, vehicles: Vehicle[]): void {
  if (!player.vehicleId) return;
  const v = vehicles.find((item) => item.id === player.vehicleId);
  if (v) {
    v.occupiedBy = 'none';
    v.speed *= 0.35;
    if (v.kind !== 'moto') {
      v.doorOpenAngle = 1.05;
    }
    const vxz = latLngToMetersXZ(v.lat, v.lng);
    const sideAngle = v.heading - Math.PI / 2;
    const rawX = vxz.x + Math.cos(sideAngle) * 2.1;
    const rawZ = vxz.z + Math.sin(sideAngle) * 2.1;
    const safe = pushPointOutOfWorld(rawX, rawZ, 0.58);
    const exitLL = clampToBounds(metersXZToLatLng(safe.x, safe.z));
    player.lat = exitLL.lat;
    player.lng = exitLL.lng;
  }
  player.vehicleId = null;
  player.speed = 0;
}

export function getCrimeRadiusForLevel(wantedLevel: number): number {
  return 75 + Math.max(1, Math.min(6, wantedLevel)) * 10;
}

export function getPassiveCooldownDuration(wantedLevel: number): number {
  return 6.0 + Math.max(1, Math.min(6, wantedLevel)) * 1.0;
}

export function triggerCrimeAlert(
  player: PlayerState,
  incidentLat: number,
  incidentLng: number,
  starsBump = 1,
  minStars = 1
): void {
  const prevState = player.wantedState;
  player.wantedLevel = Math.min(6, Math.max(minStars, player.wantedLevel + starsBump));
  player.wantedState = 'active';
  player.wantedTimer = 18 + player.wantedLevel * 2;
  player.wantedEscaping = false;
  player.wantedEvadeProgress = 0;
  player.wantedCooldownLeft = 0;
  player.wantedSightLostTimer = 0;
  if (prevState === 'none') {
    // Show crime alert first; responding patrols arrive ~2.8s later with an initial catch-up speed boost
    player.wantedDispatchLeft = 2.8;
    player.policeCatchupLeft = 8.5;
  } else if (prevState === 'passive') {
    player.wantedDispatchLeft = 0;
    player.policeCatchupLeft = Math.max(player.policeCatchupLeft ?? 0, 6.5);
  }
  player.crimeLat = incidentLat;
  player.crimeLng = incidentLng;
  player.crimeRadiusM = getCrimeRadiusForLevel(player.wantedLevel);
}

export function clearCrimeAlert(player: PlayerState): void {
  player.wantedLevel = 0;
  player.wantedState = 'none';
  player.wantedTimer = 0;
  player.wantedEscaping = false;
  player.wantedEvadeProgress = 0;
  player.wantedCooldownLeft = 0;
  player.wantedSightLostTimer = 0;
  player.wantedDispatchLeft = 0;
  player.policeCatchupLeft = 0;
  player.crimeLat = null;
  player.crimeLng = null;
  player.crimeRadiusM = 0;
  player.bustedProgress = 0;
}

export function isLineBlockedByBuildingXZ(
  ax: number,
  az: number,
  bx: number,
  bz: number
): boolean {
  const mx = (ax + bx) * 0.5;
  const mz = (az + bz) * 0.5;
  const dist = Math.hypot(bx - ax, bz - az);
  const halfDist = dist * 0.5;
  if (halfDist < 2.0) return false;

  const nearby = queryStaticCollidersNear(mx, mz, halfDist + 2.0);
  if (nearby.length === 0) return false;

  const steps = Math.min(28, Math.max(4, Math.ceil(dist / 3.5)));
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const sx = ax + (bx - ax) * t;
    const sz = az + (bz - az) * t;
    for (let i = 0; i < nearby.length; i++) {
      const col = nearby[i];
      if ((col.height ?? 4) < 2.2) continue;
      if (resolveCircleAgainstColliderInPlace(sx, sz, 0.25, col)) {
        return true;
      }
    }
  }
  return false;
}

export interface OutOfViewPoliceSpawnParams {
  playerX: number;
  playerZ: number;
  playerHeading: number;
  camX: number;
  camZ: number;
  camLookX: number;
  camLookZ: number;
  fovDeg?: number;
  aspect?: number;
  existingVehicles: ReadonlyArray<Vehicle>;
  minDistM?: number;
  maxDistM?: number;
  rng?: () => number;
}

export interface OutOfViewPoliceSpawnResult {
  node: RoadNode;
  targetNodeId: string;
  initHeading: number;
  isOccluded: boolean;
}

/**
 * Selects a road spawn node strictly outside the player's camera frustum OR hidden behind
 * solid buildings, clear of existing vehicles and spread around active police patrols.
 */
export function findOutOfViewPoliceSpawn(
  params: OutOfViewPoliceSpawnParams
): OutOfViewPoliceSpawnResult | null {
  const {
    playerX,
    playerZ,
    playerHeading,
    camX,
    camZ,
    camLookX,
    camLookZ,
    fovDeg = 60,
    aspect = 16 / 9,
    existingVehicles,
    minDistM = 92,
    maxDistM = 195,
    rng = Math.random,
  } = params;

  const lookDx = camLookX - camX;
  const lookDz = camLookZ - camZ;
  const lookLen = Math.hypot(lookDx, lookDz);
  const camFwdX = lookLen > 0.01 ? lookDx / lookLen : Math.cos(playerHeading);
  const camFwdZ = lookLen > 0.01 ? lookDz / lookLen : Math.sin(playerHeading);

  const vFovRad = (fovDeg * Math.PI) / 180;
  const halfHFov = Math.atan(Math.tan(vFovRad * 0.5) * Math.max(1.0, aspect));
  const inViewCos = Math.cos(Math.min(Math.PI * 0.85, halfHFov + 0.14));

  const vehCount = existingVehicles.length;
  const vehPosX: number[] = [];
  const vehPosZ: number[] = [];
  const activeCopDirX: number[] = [];
  const activeCopDirZ: number[] = [];

  for (let i = 0; i < vehCount; i++) {
    const ev = existingVehicles[i];
    const ex = lngToX(ev.lng);
    const ez = latToZ(ev.lat);
    vehPosX.push(ex);
    vehPosZ.push(ez);
    if (ev.kind === 'police' && ev.occupiedBy === 'npc' && ev.hp > 0) {
      const cd = Math.hypot(ex - playerX, ez - playerZ) || 1;
      activeCopDirX.push((ex - playerX) / cd);
      activeCopDirZ.push((ez - playerZ) / cd);
    }
  }

  const passes: Array<[number, number, boolean]> = [
    [minDistM, maxDistM, true],
    [Math.max(58, minDistM * 0.65), maxDistM * 1.25, true],
    [Math.max(58, minDistM * 0.65), maxDistM * 1.35, false],
  ];

  let chosenNode: RoadNode | null = null;
  let chosenOccluded = false;

  for (let pIdx = 0; pIdx < passes.length && !chosenNode; pIdx++) {
    const [rMin, rMax, requireHidden] = passes[pIdx];
    const rMin2 = rMin * rMin;
    const rMax2 = rMax * rMax;
    let bestScore = -Infinity;

    for (let i = 0; i < CALDAS_ROAD_NODES.length; i++) {
      const node = CALDAS_ROAD_NODES[i];
      if (node.neighbors.length === 0) continue;
      const nx = lngToX(node.lng);
      const nz = latToZ(node.lat);
      const pdx = nx - playerX;
      const pdz = nz - playerZ;
      const distP2 = pdx * pdx + pdz * pdz;
      if (distP2 < rMin2 || distP2 > rMax2) continue;

      let clear = true;
      for (let v = 0; v < vehCount; v++) {
        const vx = nx - vehPosX[v];
        const vz = nz - vehPosZ[v];
        if (vx * vx + vz * vz < 14 * 14) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;

      const cdx = nx - camX;
      const cdz = nz - camZ;
      const cDist = Math.hypot(cdx, cdz) || 1;
      const camDot = (cdx * camFwdX + cdz * camFwdZ) / cDist;
      const outsideFrustum = camDot <= inViewCos;
      const occluded = !outsideFrustum && isLineBlockedByBuildingXZ(camX, camZ, nx, nz);

      if (requireHidden && !outsideFrustum && !occluded) {
        continue;
      }

      // Angular spread away from sibling police patrols so units approach from multiple streets
      const distP = Math.sqrt(distP2) || 1;
      const dirPX = pdx / distP;
      const dirPZ = pdz / distP;
      let maxCopDot = -1;
      for (let c = 0; c < activeCopDirX.length; c++) {
        const dot = dirPX * activeCopDirX[c] + dirPZ * activeCopDirZ[c];
        if (dot > maxCopDot) maxCopDot = dot;
      }

      const spreadBonus = activeCopDirX.length > 0 ? (1 - maxCopDot) * 0.9 : 0;
      const viewBonus = outsideFrustum ? (camDot < 0 ? 1.3 : 0.9) : occluded ? 0.85 : -2.0;
      const mainBonus = node.isMain ? 0.35 : 0.0;
      const score = viewBonus + spreadBonus + mainBonus + rng() * 0.3;

      if (score > bestScore) {
        bestScore = score;
        chosenNode = node;
        chosenOccluded = outsideFrustum || occluded;
      }
    }
  }

  if (!chosenNode) return null;

  const spawnX = lngToX(chosenNode.lng);
  const spawnZ = latToZ(chosenNode.lat);
  let targetNodeId = chosenNode.neighbors[0] ?? chosenNode.id;
  let bestTargetDot = -Infinity;
  const toPlayerX = playerX - spawnX;
  const toPlayerZ = playerZ - spawnZ;
  const toPlayerLen = Math.hypot(toPlayerX, toPlayerZ) || 1;
  const uPX = toPlayerX / toPlayerLen;
  const uPZ = toPlayerZ / toPlayerLen;

  for (let k = 0; k < chosenNode.neighbors.length; k++) {
    const nb = getRoadNodeById(chosenNode.neighbors[k]);
    if (!nb) continue;
    const ndx = lngToX(nb.lng) - spawnX;
    const ndz = latToZ(nb.lat) - spawnZ;
    const nLen = Math.hypot(ndx, ndz) || 1;
    const dot = (ndx * uPX + ndz * uPZ) / nLen;
    if (dot > bestTargetDot) {
      bestTargetDot = dot;
      targetNodeId = nb.id;
    }
  }

  const targetNode = getRoadNodeById(targetNodeId);
  const initHeading = targetNode
    ? Math.atan2(latToZ(targetNode.lat) - spawnZ, lngToX(targetNode.lng) - spawnX)
    : Math.atan2(playerZ - spawnZ, playerX - spawnX);

  return {
    node: chosenNode,
    targetNodeId,
    initHeading,
    isOccluded: chosenOccluded,
  };
}

export function canPoliceSeePlayer(
  unitLat: number,
  unitLng: number,
  unitHeading: number,
  player: PlayerState,
  maxDistM: number,
  closeRadiusM: number
): boolean {
  const ux = lngToX(unitLng);
  const uz = latToZ(unitLat);
  const px = lngToX(player.lng);
  const pz = latToZ(player.lat);
  const dx = px - ux;
  const dz = pz - uz;
  const distSq = dx * dx + dz * dz;
  if (distSq > maxDistM * maxDistM) return false;

  const dist = Math.sqrt(distSq);
  if (dist > closeRadiusM && dist > 1e-4) {
    const fwdX = Math.cos(unitHeading);
    const fwdZ = Math.sin(unitHeading);
    const dot = (dx * fwdX + dz * fwdZ) / dist;
    if (dot < 0.35) return false;
  }

  return !isLineBlockedByBuildingXZ(ux, uz, px, pz);
}

export function stepWantedDecay(player: PlayerState, dt: number): void {
  if (player.wantedLevel <= 0) {
    clearCrimeAlert(player);
    return;
  }
  if (player.wantedTimer > 0) {
    player.wantedTimer = Math.max(0, player.wantedTimer - dt);
  }
}

export function stepPolicePursuitAndEscape(
  player: PlayerState,
  vehicles: Vehicle[],
  peds: Pedestrian[],
  dt: number
): { escaped: boolean; enteredPassive: boolean; spottedAgain: boolean } {
  if (player.wantedLevel <= 0) {
    clearCrimeAlert(player);
    return { escaped: false, enteredPassive: false, spottedAgain: false };
  }

  if (player.crimeLat === null || player.crimeLng === null || player.crimeRadiusM <= 0) {
    player.crimeLat = player.lat;
    player.crimeLng = player.lng;
    player.crimeRadiusM = getCrimeRadiusForLevel(player.wantedLevel);
  }
  if (player.wantedState === 'none') {
    player.wantedState = 'active';
  }

  const crimeCenter = { lat: player.crimeLat, lng: player.crimeLng };
  const distFromCrime = haversineMeters(player, crimeCenter);
  const insideCrimeArea = distFromCrime <= player.crimeRadiusM;
  const playerNearCrimeArea = distFromCrime <= player.crimeRadiusM + 20;

  let closestPoliceDist = Infinity;
  let anyActiveSight = false;
  let spottedInCrimeArea = false;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.kind !== 'police' || v.occupiedBy === 'player' || v.hp <= 0) continue;
    const d = haversineMeters(player, v);
    if (d < closestPoliceDist) closestPoliceDist = d;

    if (player.wantedState === 'active') {
      if (d < 22 || canPoliceSeePlayer(v.lat, v.lng, v.heading, player, 52, 16)) {
        anyActiveSight = true;
      }
    } else {
      const copInArea = haversineMeters(v, crimeCenter) <= player.crimeRadiusM + 40;
      if ((copInArea || playerNearCrimeArea) && canPoliceSeePlayer(v.lat, v.lng, v.heading, player, 44, 12)) {
        spottedInCrimeArea = true;
      }
    }
  }

  for (let i = 0; i < peds.length; i++) {
    const p = peds[i];
    if (p.role !== 'police' || p.state === 'ko') continue;
    const d = haversineMeters(player, p);
    if (d < closestPoliceDist) closestPoliceDist = d;

    if (player.wantedState === 'active') {
      if (d < 14 || canPoliceSeePlayer(p.lat, p.lng, p.heading, player, 28, 10)) {
        anyActiveSight = true;
      }
    } else {
      const copInArea = haversineMeters(p, crimeCenter) <= player.crimeRadiusM + 35;
      if ((copInArea || playerNearCrimeArea) && canPoliceSeePlayer(p.lat, p.lng, p.heading, player, 24, 8)) {
        spottedInCrimeArea = true;
      }
    }
  }

  if (player.wantedState === 'active') {
    player.wantedEscaping = false;

    // Alert-first delay: show stars and crime circle before police patrols mobilize
    if ((player.wantedDispatchLeft ?? 0) > 0) {
      player.wantedDispatchLeft = Math.max(0, player.wantedDispatchLeft - dt);
      player.wantedSightLostTimer = 0;
      return { escaped: false, enteredPassive: false, spottedAgain: false };
    }

    if ((player.policeCatchupLeft ?? 0) > 0) {
      player.policeCatchupLeft = Math.max(0, player.policeCatchupLeft - dt);
    }

    if (closestPoliceDist < 11 && player.speed < 3.0) {
      player.bustedProgress = Math.min(1, player.bustedProgress + dt * 0.32);
    } else {
      player.bustedProgress = Math.max(0, player.bustedProgress - dt * 0.45);
    }

    // Police CANNOT enter passive search mode while the player remains inside the crime circle!
    if (anyActiveSight || insideCrimeArea) {
      player.wantedSightLostTimer = 0;
    } else {
      player.wantedSightLostTimer += dt;
      if (player.wantedSightLostTimer >= 0.9) {
        const total = getPassiveCooldownDuration(player.wantedLevel);
        player.wantedState = 'passive';
        player.wantedEscaping = true;
        player.wantedCooldownLeft = total;
        player.wantedEvadeProgress = 0;
        player.bustedProgress = 0;
        return { escaped: false, enteredPassive: true, spottedAgain: false };
      }
    }

    return { escaped: false, enteredPassive: false, spottedAgain: false };
  }

  // Passive search state: only re-aggro if a police unit passing through/near the crime area sees the player
  player.wantedEscaping = true;
  player.bustedProgress = Math.max(0, player.bustedProgress - dt * 0.7);

  if (spottedInCrimeArea) {
    player.wantedState = 'active';
    player.wantedEscaping = false;
    player.wantedEvadeProgress = 0;
    player.wantedCooldownLeft = 0;
    player.wantedSightLostTimer = 0;
    player.wantedDispatchLeft = 0;
    player.policeCatchupLeft = 7.0;
    return { escaped: false, enteredPassive: false, spottedAgain: true };
  }

  const totalCooldown = getPassiveCooldownDuration(player.wantedLevel);
  if (player.wantedCooldownLeft <= 0) {
    player.wantedCooldownLeft = totalCooldown;
  }
  const cooldownRate = insideCrimeArea ? 1.0 : 1.35;
  player.wantedCooldownLeft = Math.max(0, player.wantedCooldownLeft - dt * cooldownRate);
  player.wantedEvadeProgress = Math.min(1, 1 - player.wantedCooldownLeft / totalCooldown);

  if (player.wantedCooldownLeft <= 0) {
    clearCrimeAlert(player);
    player.cash += 100;
    return { escaped: true, enteredPassive: false, spottedAgain: false };
  }

  return { escaped: false, enteredPassive: false, spottedAgain: false };
}
