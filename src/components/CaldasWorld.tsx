import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GameAudio } from '../game/audio';
import {
  CALDAS_CENTER,
  CALDAS_OFFLINE_PLACES,
  CALDAS_URBAN_BOUNDS,
  elevationMetersAtXZ,
  findNearestRoadNode,
  findShortestRoadPath,
  getRoadNameAtXZ,
  getSectorName,
  getSurfaceAtXZ,
  getTerrainSlopeXZ,
  groundHeightAtXZ,
  haversineMeters,
  latLngToMetersXZ,
  latToZ,
  lngToX,
  metersXZToLatLng,
} from '../game/geo';
import {
  activateMission,
  buildMissionsFromAnchors,
  consumeRouteProgress,
  findNearestAvailableMission,
  stepActiveMission,
} from '../game/missions';
import {
  exitVehicle,
  findNearestStealableVehicle,
  findOutOfViewPoliceSpawn,
  normalizeAngle,
  resolveCollisions,
  stepPedestrians,
  stepPlayerOnFoot,
  stepPolicePursuitAndEscape,
  stepTrafficAI,
  stepVehiclePhysics,
  stepWantedDecay,
} from '../game/physics';
import {
  startHijackSequence,
  stepHijackSequence,
  type HijackSequenceState,
} from '../game/hijack';
import type {
  CaldasPlace,
  CameraPreset,
  CustomWaypoint,
  DrivingSurface,
  GamePhase,
  HudSnapshot,
  InputSnapshot,
  LatLng,
  Pedestrian,
  PlayerState,
  SideMission,
  Vehicle,
  VehicleBannerInfo,
  WeaponId,
  WeatherState,
  ZoneBannerInfo,
} from '../game/types';
import { createInitialWeather, cycleWeather, getWeatherModifiers, stepWeather, WEATHER_LABELS } from '../game/weather';
import { createInitialPedestrians, createInitialPlayer, createInitialVehicles, VEHICLE_SPECS } from '../game/worldInit';
import { createChaseCameraState, stepChaseCamera, type ChaseCameraState } from '../game/camera';
import {
  computeVehicleSurfaceRumble,
  createGamepadEdgeTracker,
  decodeGamepad,
  detectGamepadProfile,
  getGamepadDisplayName,
  selectActiveGamepad,
  stepGamepadEdges,
  triggerGamepadRumble,
  type GamepadProfile,
} from '../game/gamepad';
import {
  applyGamepadMenuEventToDom,
  clearGamepadMenuFocus,
  createGamepadMenuRepeater,
  ensureDefaultGamepadFocus,
  stepGamepadMenuNav,
} from '../game/gamepadMenu';
import {
  PISTOL_COOLDOWN_SEC,
  PISTOL_MAG_SIZE,
  PISTOL_MAX_RANGE_M,
  PISTOL_RELOAD_SEC,
  applyWeaponShotImpact,
  castWeaponRay,
  selectWeaponFromWheelVector,
} from '../game/weapons';
import {
  applyCharacterAimPose,
  applyCharacterHijackPose,
  applyCharacterSeatedPose,
  applyEjectedDriverPose,
  createCharacterGroup,
  resetCharacterStandingPose,
  setCharacterLodAndShadow,
  setVehicleLodAndShadow,
  updateVehicleDamageVisuals,
  type CharacterRig,
  type VehicleRig,
} from '../game3d/models3d';
import {
  CharacterRigPool,
  VehicleRigPool,
  disposeActiveCharacterRig,
  disposeActiveVehicleRig,
} from '../game3d/rigPool';
import { detectTextureCompressionCaps } from '../game3d/textureCompression';
import {
  computeEffectiveBudgets,
  getDefaultGraphicsSettings,
  loadGraphicsSettings,
  saveGraphicsSettings,
  type EffectiveRenderBudgets,
  type GraphicsSettings,
  type PerformanceTelemetry,
} from '../game/graphicsSettings';
import { syncWorldPopulationBubble } from '../game/populationStreaming';
import { createBulletDecalPool3D, type BulletDecalPool3D } from '../game3d/bulletDecals3d';
import { ParticlePool3D } from '../game3d/particles3d';
import { createWeather3DRig } from '../game3d/weather3d';
import { createCaldasWorldProps3D, type WorldProps3D } from '../game3d/worldProps3d';
import { GameHud } from './GameHud';
import { GraphicsSettingsModal } from './GraphicsSettingsModal';
import type { GtaMinimapLiveState } from './GtaMinimap';
import { MapPickerModal } from './MapPickerModal';
import { StatusModal } from './StatusModal';
import { TitleOverlay } from './TitleOverlay';
import { WeaponWheel } from './WeaponWheel';

const CAMERA_SEQUENCE: CameraPreset[] = ['chase', 'far', 'hood'];

const CAMERA_LABELS: Record<CameraPreset, string> = {
  chase: 'Tercera persona',
  far: 'Cámara amplia',
  hood: 'Capó / Cerca',
};

const INITIAL_HUD: HudSnapshot = {
  phase: 'title',
  hp: 100,
  maxHp: 100,
  stamina: 100,
  cash: 250,
  wantedLevel: 0,
  wantedState: 'none',
  wantedDispatching: false,
  wantedEscaping: false,
  wantedEvadeProgress: 0,
  wantedCooldownLeft: 0,
  bustedProgress: 0,
  speedKmh: 0,
  inVehicle: false,
  vehicleName: '',
  vehicleHp: 0,
  vehicleMaxHp: 0,
  gamepadConnected: false,
  gamepadProfile: 'generic',
  gamepadLabel: '',
  nearbyVehicleName: null,
  nearbyMissionTitle: null,
  activeMission: null,
  customWaypoint: null,
  availableMissionsCount: 5,
  completedMissionsCount: 0,
  stolenVehiclesCount: 0,
  weather: 'clear',
  weatherLabel: WEATHER_LABELS.clear,
  sectorName: 'Parque Principal',
  roadName: 'Calle 129 Sur',
  altitudeM: 1753,
  mapType: 'hybrid',
  cameraMode: 'chase',
  muted: false,
  placesLoadedCount: CALDAS_OFFLINE_PLACES.length,
  elapsedSec: 0,
  endReason: null,
  toastText: null,
  vehicleBanner: null,
  zoneBanner: null,
  equippedWeapon: 'unarmed',
  pistolAmmo: PISTOL_MAG_SIZE,
  pistolMagSize: PISTOL_MAG_SIZE,
  isReloading: false,
  isAiming: false,
  crosshairSpread: 0,
  hitMarkerActive: false,
  hitMarkerKill: false,
};

function hudSnapshotsEqual(a: HudSnapshot, b: HudSnapshot): boolean {
  if (
    a.phase !== b.phase ||
    a.hp !== b.hp ||
    a.stamina !== b.stamina ||
    a.cash !== b.cash ||
    a.wantedLevel !== b.wantedLevel ||
    a.wantedState !== b.wantedState ||
    Boolean(a.wantedDispatching) !== Boolean(b.wantedDispatching) ||
    a.wantedEscaping !== b.wantedEscaping ||
    Math.round(a.wantedEvadeProgress * 100) !== Math.round(b.wantedEvadeProgress * 100) ||
    Math.ceil(a.wantedCooldownLeft) !== Math.ceil(b.wantedCooldownLeft) ||
    Math.round(a.bustedProgress * 100) !== Math.round(b.bustedProgress * 100) ||
    a.speedKmh !== b.speedKmh ||
    a.inVehicle !== b.inVehicle ||
    a.vehicleName !== b.vehicleName ||
    a.vehicleHp !== b.vehicleHp ||
    a.vehicleGear !== b.vehicleGear ||
    a.vehicleBraking !== b.vehicleBraking ||
    a.vehicleHandbraking !== b.vehicleHandbraking ||
    a.vehicleDrifting !== b.vehicleDrifting ||
    Math.round((a.vehicleRpmNorm ?? 0) * 20) !== Math.round((b.vehicleRpmNorm ?? 0) * 20) ||
    Boolean(a.gamepadConnected) !== Boolean(b.gamepadConnected) ||
    a.gamepadProfile !== b.gamepadProfile ||
    a.nearbyVehicleName !== b.nearbyVehicleName ||
    a.nearbyMissionTitle !== b.nearbyMissionTitle ||
    a.availableMissionsCount !== b.availableMissionsCount ||
    a.completedMissionsCount !== b.completedMissionsCount ||
    a.stolenVehiclesCount !== b.stolenVehiclesCount ||
    a.weather !== b.weather ||
    a.sectorName !== b.sectorName ||
    a.roadName !== b.roadName ||
    a.cameraMode !== b.cameraMode ||
    a.muted !== b.muted ||
    a.endReason !== b.endReason ||
    a.toastText !== b.toastText ||
    a.vehicleBanner !== b.vehicleBanner ||
    a.zoneBanner !== b.zoneBanner ||
    a.equippedWeapon !== b.equippedWeapon ||
    a.pistolAmmo !== b.pistolAmmo ||
    Boolean(a.isReloading) !== Boolean(b.isReloading) ||
    Boolean(a.isAiming) !== Boolean(b.isAiming) ||
    Math.round((a.crosshairSpread ?? 0) * 10) !== Math.round((b.crosshairSpread ?? 0) * 10) ||
    Boolean(a.hitMarkerActive) !== Boolean(b.hitMarkerActive) ||
    Boolean(a.hitMarkerKill) !== Boolean(b.hitMarkerKill)
  ) {
    return false;
  }
  if (a.phase !== 'playing' && Math.floor(a.elapsedSec) !== Math.floor(b.elapsedSec)) {
    return false;
  }
  if (Boolean(a.activeMission) !== Boolean(b.activeMission)) return false;
  if (a.activeMission && b.activeMission) {
    if (
      a.activeMission.title !== b.activeMission.title ||
      a.activeMission.objectiveText !== b.activeMission.objectiveText ||
      Math.ceil(a.activeMission.timeLeftSec) !== Math.ceil(b.activeMission.timeLeftSec) ||
      Math.round(a.activeMission.distanceM) !== Math.round(b.activeMission.distanceM)
    ) {
      return false;
    }
  }
  if (Boolean(a.customWaypoint) !== Boolean(b.customWaypoint)) return false;
  if (a.customWaypoint && b.customWaypoint) {
    if (
      a.customWaypoint.label !== b.customWaypoint.label ||
      Math.round(a.customWaypoint.distanceM) !== Math.round(b.customWaypoint.distanceM)
    ) {
      return false;
    }
  }
  return true;
}

export const CaldasWorld: React.FC = () => {
  const mountRef = useRef<HTMLDivElement | null>(null);

  const speechBubbleRefs = useRef<Array<HTMLDivElement | null>>([null, null, null, null]);
  const speechTextRefs = useRef<Array<HTMLSpanElement | null>>([null, null, null, null]);
  const speechRoleRefs = useRef<Array<HTMLSpanElement | null>>([null, null, null, null]);

  const [hud, setHud] = useState<HudSnapshot>(INITIAL_HUD);
  const [missionBoardOpen, setMissionBoardOpen] = useState(false);
  const [mapModalOpen, setMapModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement)
  );
  const [graphicsSettings, setGraphicsSettings] = useState<GraphicsSettings>(() =>
    loadGraphicsSettings(false)
  );
  const [perfTelemetry, setPerfTelemetry] = useState<PerformanceTelemetry>({
    fps: 60,
    drawCalls: 0,
    triangles: 0,
    visibleChunks: 0,
    totalChunks: 0,
    activeVehicles: 0,
    activePeds: 0,
    renderWidth: typeof window !== 'undefined' ? window.innerWidth : 1280,
    renderHeight: typeof window !== 'undefined' ? window.innerHeight : 720,
  });
  const [missionsUi, setMissionsUi] = useState<SideMission[]>(() =>
    buildMissionsFromAnchors(CALDAS_OFFLINE_PLACES)
  );
  const [placesUi] = useState<CaldasPlace[]>(() => CALDAS_OFFLINE_PLACES);
  const [customWaypointUi, setCustomWaypointUi] = useState<CustomWaypoint | null>(null);

  const mapModalOpenRef = useRef(false);
  mapModalOpenRef.current = mapModalOpen;
  const settingsModalOpenRef = useRef(false);
  settingsModalOpenRef.current = settingsModalOpen;
  const missionBoardOpenRef = useRef(false);
  missionBoardOpenRef.current = missionBoardOpen;
  const hijackSeqRef = useRef<HijackSequenceState | null>(null);
  const graphicsSettingsRef = useRef<GraphicsSettings>(graphicsSettings);
  graphicsSettingsRef.current = graphicsSettings;
  const budgetsRef = useRef<EffectiveRenderBudgets>(computeEffectiveBudgets(graphicsSettings));
  budgetsRef.current = computeEffectiveBudgets(graphicsSettings);
  const isSoftwareGlRef = useRef<boolean>(false);
  const perfTelemetryRef = useRef<PerformanceTelemetry>(perfTelemetry);
  const streamIdCounterRef = useRef({ vehicle: 1, ped: 1 });
  const lastStreamRef = useRef({ x: 0, z: 0, timer: 0, densityKey: '' });

  const phaseRef = useRef<GamePhase>('title');
  const cameraPresetRef = useRef<CameraPreset>('chase');
  const chaseCamStateRef = useRef<ChaseCameraState>(createChaseCameraState(-Math.PI / 2));
  const userOrbitOffsetRef = useRef<number>(0);
  const cameraPitchRef = useRef<number>(0.24);
  const cameraZoomOffsetRef = useRef<number>(0);
  const orbitIdleTimeRef = useRef<number>(2.0);
  const lookBehindRef = useRef<boolean>(false);
  const headlightsManualRef = useRef<boolean>(true);
  const steerInputRef = useRef<number>(0);
  const draggingLookRef = useRef<{ active: boolean; lastX: number; lastY: number; movedDist: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
    movedDist: 0,
  });

  const playerRef = useRef<PlayerState>(createInitialPlayer());
  const vehiclesRef = useRef<Vehicle[]>(createInitialVehicles());
  const pedestriansRef = useRef<Pedestrian[]>(createInitialPedestrians());
  const missionsRef = useRef<SideMission[]>(buildMissionsFromAnchors(CALDAS_OFFLINE_PLACES));
  const customWaypointRef = useRef<CustomWaypoint | null>(null);
  const placesRef = useRef<CaldasPlace[]>(CALDAS_OFFLINE_PLACES);
  const minimapLiveRef = useRef<GtaMinimapLiveState>({
    player: playerRef.current,
    vehicles: vehiclesRef.current,
    missions: missionsRef.current,
    customWaypoint: customWaypointRef.current,
    cameraYaw: chaseCamStateRef.current.yaw,
    timeSec: 0,
  });
  const weatherRef = useRef<WeatherState>(createInitialWeather());
  const audioRef = useRef<GameAudio>(new GameAudio());

  const worldPropsRef = useRef<WorldProps3D | null>(null);
  const maxAnisotropyRef = useRef<number>(4);
  const particles3dRef = useRef<ParticlePool3D | null>(null);
  const bulletDecals3dRef = useRef<BulletDecalPool3D | null>(null);

  const [weaponWheelUi, setWeaponWheelUi] = useState<{
    open: boolean;
    selected: WeaponId;
    dx: number;
    dy: number;
    ammo: number;
    magSize: number;
  }>({
    open: false,
    selected: 'unarmed',
    dx: 0,
    dy: 0,
    ammo: PISTOL_MAG_SIZE,
    magSize: PISTOL_MAG_SIZE,
  });
  const weaponWheelRef = useRef<{
    open: boolean;
    selected: WeaponId;
    dx: number;
    dy: number;
    lastSyncMs: number;
  }>({
    open: false,
    selected: 'unarmed',
    dx: 0,
    dy: 0,
    lastSyncMs: 0,
  });
  const aimMouseHeldRef = useRef<boolean>(false);
  const fireMouseHeldRef = useRef<boolean>(false);
  const fireJustPressedRef = useRef<boolean>(false);
  const weaponVisualStateRef = useRef<{
    isAiming: boolean;
    aimPitch: number;
    recoil01: number;
    muzzleFlashActive: boolean;
  }>({
    isAiming: false,
    aimPitch: 0,
    recoil01: 0,
    muzzleFlashActive: false,
  });

  const hitstopTimerRef = useRef<number>(0);
  const traumaRef = useRef<number>(0);
  const elapsedSecRef = useRef<number>(0);
  const stolenCountRef = useRef<number>(0);
  const completedCountRef = useRef<number>(0);
  const endReasonRef = useRef<'wasted' | 'busted' | null>(null);
  const toastRef = useRef<{ text: string; timer: number } | null>(null);
  const vehicleBannerRef = useRef<{ info: VehicleBannerInfo; timer: number } | null>(null);
  const zoneBannerRef = useRef<{ info: ZoneBannerInfo; timer: number } | null>(null);
  const lastSectorRef = useRef<string>(getSectorName(CALDAS_CENTER.lat, CALDAS_CENTER.lng));
  const nextPoliceSpawnIdRef = useRef<number>(1);

  const keysHeldRef = useRef<Record<string, boolean>>({});
  const justPressedRef = useRef<{
    interact: boolean;
    honk: boolean;
    mission: boolean;
    jump: boolean;
  }>({ interact: false, honk: false, mission: false, jump: false });

  const gamepadIndexRef = useRef<number | null>(null);
  const gamepadEdgeTrackerRef = useRef(createGamepadEdgeTracker());
  const gamepadMenuRepeaterRef = useRef(createGamepadMenuRepeater());
  const gamepadStatusRef = useRef<{
    connected: boolean;
    profile: GamepadProfile;
    label: string;
  }>({ connected: false, profile: 'generic', label: '' });
  const prevDriveSurfaceRef = useRef<DrivingSurface | null>(null);
  const driveDistTraveledRef = useRef<number>(0);
  const lastSurfaceRumbleMsRef = useRef<number>(0);
  const crashRumbleUntilMsRef = useRef<number>(0);

  const showToast = useCallback((text: string, duration = 2.6) => {
    toastRef.current = { text, timer: duration };
  }, []);

  const syncBodyState = useCallback((nextPhase: GamePhase) => {
    document.body.dataset.state = nextPhase;
  }, []);

  const resetWorld = useCallback(
    (targetPhase: GamePhase) => {
      playerRef.current = createInitialPlayer();
      vehiclesRef.current = createInitialVehicles();
      pedestriansRef.current = createInitialPedestrians();
      missionsRef.current = buildMissionsFromAnchors(placesRef.current);
      setMissionsUi([...missionsRef.current]);
      customWaypointRef.current = null;
      minimapLiveRef.current.player = playerRef.current;
      minimapLiveRef.current.vehicles = vehiclesRef.current;
      minimapLiveRef.current.missions = missionsRef.current;
      minimapLiveRef.current.customWaypoint = null;
      setCustomWaypointUi(null);
      weatherRef.current = createInitialWeather();
      particles3dRef.current?.reset();
      bulletDecals3dRef.current?.reset();
      weaponWheelRef.current = {
        open: false,
        selected: 'unarmed',
        dx: 0,
        dy: 0,
        lastSyncMs: 0,
      };
      setWeaponWheelUi({
        open: false,
        selected: 'unarmed',
        dx: 0,
        dy: 0,
        ammo: PISTOL_MAG_SIZE,
        magSize: PISTOL_MAG_SIZE,
      });
      aimMouseHeldRef.current = false;
      fireMouseHeldRef.current = false;
      fireJustPressedRef.current = false;
      weaponVisualStateRef.current = {
        isAiming: false,
        aimPitch: 0,
        recoil01: 0,
        muzzleFlashActive: false,
      };
      chaseCamStateRef.current = createChaseCameraState(playerRef.current.heading);
      userOrbitOffsetRef.current = 0;
      cameraPitchRef.current = 0.24;
      cameraZoomOffsetRef.current = 0;
      orbitIdleTimeRef.current = 2.0;
      lookBehindRef.current = false;
      steerInputRef.current = 0;
      hitstopTimerRef.current = 0;
      traumaRef.current = 0;
      hijackSeqRef.current = null;
      elapsedSecRef.current = 0;
      stolenCountRef.current = 0;
      completedCountRef.current = 0;
      endReasonRef.current = null;
      toastRef.current = null;
      vehicleBannerRef.current = null;
      zoneBannerRef.current = null;
      lastSectorRef.current = getSectorName(playerRef.current.lat, playerRef.current.lng);
      keysHeldRef.current = {};
      justPressedRef.current = { interact: false, honk: false, mission: false, jump: false };
      phaseRef.current = targetPhase;
      if (targetPhase !== 'playing') {
        document.exitPointerLock?.();
      }
      syncBodyState(targetPhase);
      setHud((prev) => ({
        ...prev,
        phase: targetPhase,
        hp: 100,
        cash: 250,
        wantedLevel: 0,
        wantedState: 'none',
        wantedDispatching: false,
        wantedEscaping: false,
        wantedEvadeProgress: 0,
        wantedCooldownLeft: 0,
        bustedProgress: 0,
        inVehicle: false,
        speedKmh: 0,
        activeMission: null,
        customWaypoint: null,
        vehicleBanner: null,
        zoneBanner: null,
        endReason: null,
        equippedWeapon: 'unarmed',
        pistolAmmo: PISTOL_MAG_SIZE,
        pistolMagSize: PISTOL_MAG_SIZE,
        isReloading: false,
        isAiming: false,
        crosshairSpread: 0,
        hitMarkerActive: false,
        hitMarkerKill: false,
      }));
      setMissionBoardOpen(false);
      setMapModalOpen(false);
    },
    [syncBodyState]
  );

  const startGame = useCallback(
    (fromGesture = true) => {
      if (fromGesture) {
        audioRef.current.unlock();
      }
      if (phaseRef.current === 'gameover') {
        resetWorld('playing');
      } else {
        chaseCamStateRef.current = createChaseCameraState(playerRef.current.heading);
        userOrbitOffsetRef.current = 0;
        keysHeldRef.current = {};
        phaseRef.current = 'playing';
        syncBodyState('playing');
        setHud((prev) => ({ ...prev, phase: 'playing' }));
        showToast('Bienvenido a Caldas 3D · Usa [G] para abrir el mapa GPS', 3.4);
      }
    },
    [resetWorld, showToast, syncBodyState]
  );

  const togglePause = useCallback(() => {
    if (phaseRef.current === 'playing') {
      phaseRef.current = 'paused';
      document.exitPointerLock?.();
      syncBodyState('paused');
      setHud((prev) => ({ ...prev, phase: 'paused' }));
      audioRef.current.silenceLoops();
      keysHeldRef.current = {};
      lookBehindRef.current = false;
      steerInputRef.current = 0;
      setMissionBoardOpen(false);
      setMapModalOpen(false);
    } else if (phaseRef.current === 'paused') {
      phaseRef.current = 'playing';
      syncBodyState('playing');
      setHud((prev) => ({ ...prev, phase: 'playing' }));
      keysHeldRef.current = {};
      lookBehindRef.current = false;
      steerInputRef.current = 0;
    }
  }, [syncBodyState]);

  const handleCycleWeather = useCallback(() => {
    weatherRef.current = cycleWeather(weatherRef.current);
    showToast(`Clima: ${WEATHER_LABELS[weatherRef.current.next]}`, 2.2);
  }, [showToast]);

  const handleCycleCamera = useCallback(() => {
    const idx = CAMERA_SEQUENCE.indexOf(cameraPresetRef.current);
    const next = CAMERA_SEQUENCE[(idx + 1) % CAMERA_SEQUENCE.length];
    cameraPresetRef.current = next;
    showToast(`Cámara: ${CAMERA_LABELS[next]}`, 1.8);
  }, [showToast]);

  const handleToggleMute = useCallback(() => {
    audioRef.current.toggleMute();
  }, []);

  const handleOpenMap = useCallback(() => {
    document.exitPointerLock?.();
    keysHeldRef.current = {};
    lookBehindRef.current = false;
    draggingLookRef.current.active = false;
    setMissionBoardOpen(false);
    setSettingsModalOpen(false);
    setMapModalOpen(true);
  }, []);

  const handleOpenSettings = useCallback(() => {
    document.exitPointerLock?.();
    keysHeldRef.current = {};
    lookBehindRef.current = false;
    draggingLookRef.current.active = false;
    setMissionBoardOpen(false);
    setMapModalOpen(false);
    setPerfTelemetry({ ...perfTelemetryRef.current });
    setSettingsModalOpen(true);
  }, []);

  const handleChangeGraphicsSettings = useCallback((next: GraphicsSettings) => {
    setGraphicsSettings(next);
    saveGraphicsSettings(next);
  }, []);

  const handleResetGraphicsSettings = useCallback(() => {
    const def = getDefaultGraphicsSettings(isSoftwareGlRef.current);
    setGraphicsSettings(def);
    saveGraphicsSettings(def);
    showToast('Opciones gráficas restablecidas', 1.8);
  }, [showToast]);

  const handleToggleFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => undefined);
    } else {
      const targetEl = document.documentElement;
      if (targetEl?.requestFullscreen) {
        targetEl.requestFullscreen().catch(() => {
          showToast('Pantalla completa bloqueada por el navegador', 2.0);
        });
      }
    }
  }, [showToast]);

  const handleClearWaypoint = useCallback(() => {
    customWaypointRef.current = null;
    minimapLiveRef.current.customWaypoint = null;
    setCustomWaypointUi(null);
    showToast('Destino GPS cancelado', 1.8);
  }, [showToast]);

  const handleSelectCustomDestination = useCallback(
    (dest: LatLng, label: string) => {
      const origin = { lat: playerRef.current.lat, lng: playerRef.current.lng };
      const offlineRoute = findShortestRoadPath(origin, dest);
      const wp: CustomWaypoint = {
        lat: dest.lat,
        lng: dest.lng,
        label,
        routePath: offlineRoute,
      };
      customWaypointRef.current = wp;
      minimapLiveRef.current.customWaypoint = wp;
      setCustomWaypointUi({ ...wp });
      audioRef.current.playMissionChime(false);
      showToast(`Ruta GPS trazada: ${label}`, 2.6);
    },
    [showToast]
  );

  const startMissionWithRoute = useCallback(
    (missionId: string) => {
      const targetMission = missionsRef.current.find((m) => m.id === missionId);
      if (!targetMission || targetMission.status === 'completed') return;

      const offlineRoute = findShortestRoadPath(
        { lat: playerRef.current.lat, lng: playerRef.current.lng },
        { lat: targetMission.targetLat, lng: targetMission.targetLng }
      );
      activateMission(targetMission, missionsRef.current, offlineRoute);
      setMissionsUi([...missionsRef.current]);
      setMissionBoardOpen(false);
      audioRef.current.playMissionChime(false);
      showToast(`Misión activa: ${targetMission.title}`, 2.8);
    },
    [showToast]
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('autostart') === '1') {
      startGame(false);
    } else {
      syncBodyState('title');
    }
  }, [startGame, syncBodyState]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }

      audioRef.current.unlock();
      const code = e.code;

      if (e.code === 'F11') {
        e.preventDefault();
        handleToggleFullscreen();
        return;
      }

      if (settingsModalOpenRef.current) {
        if (code === 'Escape' || code === 'KeyO') {
          e.preventDefault();
          setSettingsModalOpen(false);
        }
        return;
      }

      if (mapModalOpenRef.current) {
        if (code === 'Escape' || code === 'KeyG') {
          e.preventDefault();
          setMapModalOpen(false);
        }
        return;
      }

      if (phaseRef.current === 'title') {
        if (code === 'Enter' || code === 'Space') {
          e.preventDefault();
          startGame();
        } else if (code === 'KeyG' && !e.repeat) {
          e.preventDefault();
          handleOpenMap();
        } else if (code === 'KeyO' && !e.repeat) {
          e.preventDefault();
          handleOpenSettings();
        }
        return;
      }

      if (code === 'Escape' || code === 'KeyP') {
        e.preventDefault();
        togglePause();
        return;
      }

      if (code === 'KeyO' && !e.repeat) {
        e.preventDefault();
        handleOpenSettings();
        return;
      }

      if (phaseRef.current !== 'playing') {
        if (phaseRef.current === 'gameover' && (code === 'Enter' || code === 'Space')) {
          e.preventDefault();
          resetWorld('playing');
        }
        return;
      }

      if (code === 'KeyG' && !e.repeat) {
        e.preventDefault();
        handleOpenMap();
        return;
      } else if (code === 'KeyF' && !e.repeat) {
        justPressedRef.current.interact = true;
      } else if (code === 'KeyH' && !e.repeat) {
        justPressedRef.current.honk = true;
      } else if (code === 'KeyE' && !e.repeat) {
        justPressedRef.current.mission = true;
      } else if (code === 'Space' && !e.repeat) {
        justPressedRef.current.jump = true;
      } else if (code === 'KeyB') {
        lookBehindRef.current = true;
      } else if (code === 'KeyL' && !e.repeat) {
        headlightsManualRef.current = !headlightsManualRef.current;
        showToast(headlightsManualRef.current ? 'Luces: Encendidas' : 'Luces: Apagadas', 1.5);
      } else if (code === 'KeyC' && !e.repeat) {
        handleCycleWeather();
      } else if (code === 'KeyV' && !e.repeat) {
        handleCycleCamera();
      } else if (code === 'KeyM' && !e.repeat) {
        handleToggleMute();
      } else if (code === 'KeyR' && !e.repeat) {
        resetWorld('playing');
      } else if (code === 'KeyJ' && !e.repeat) {
        setMissionBoardOpen((prev) => !prev);
      } else if (code === 'Tab') {
        e.preventDefault();
        if (!e.repeat && !weaponWheelRef.current.open) {
          const curW = playerRef.current.equippedWeapon ?? 'unarmed';
          const initDx = curW === 'pistol' ? 46 : -46;
          weaponWheelRef.current = {
            open: true,
            selected: curW,
            dx: initDx,
            dy: 0,
            lastSyncMs: performance.now(),
          };
          draggingLookRef.current.active = false;
          setMissionBoardOpen(false);
          setWeaponWheelUi({
            open: true,
            selected: curW,
            dx: initDx,
            dy: 0,
            ammo: playerRef.current.pistolAmmo ?? PISTOL_MAG_SIZE,
            magSize: playerRef.current.pistolMagSize ?? PISTOL_MAG_SIZE,
          });
        }
      }

      keysHeldRef.current[code] = true;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(code)) {
        e.preventDefault();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      keysHeldRef.current[e.code] = false;
      if (e.code === 'KeyB') {
        lookBehindRef.current = false;
      } else if (e.code === 'Tab') {
        e.preventDefault();
        if (weaponWheelRef.current.open) {
          const chosen = weaponWheelRef.current.selected;
          weaponWheelRef.current.open = false;
          if ((playerRef.current.equippedWeapon ?? 'unarmed') !== chosen) {
            playerRef.current.equippedWeapon = chosen;
            audioRef.current.playWeaponSwitch();
          }
          setWeaponWheelUi((prev) => ({ ...prev, open: false, selected: chosen }));
        }
      }
    };

    const clearInputs = () => {
      keysHeldRef.current = {};
      lookBehindRef.current = false;
      steerInputRef.current = 0;
      draggingLookRef.current.active = false;
      aimMouseHeldRef.current = false;
      fireMouseHeldRef.current = false;
      fireJustPressedRef.current = false;
      if (weaponWheelRef.current.open) {
        weaponWheelRef.current.open = false;
        setWeaponWheelUi((prev) => ({ ...prev, open: false }));
      }
    };

    const onGamepadConnected = (ev: GamepadEvent) => {
      const pad = ev.gamepad ?? selectActiveGamepad(navigator.getGamepads?.() ?? [], null);
      if (!pad) return;
      const profile = detectGamepadProfile(pad.id);
      const label = getGamepadDisplayName(profile);
      gamepadIndexRef.current = pad.index;
      gamepadStatusRef.current = { connected: true, profile, label };
      setHud((prev) => ({
        ...prev,
        gamepadConnected: true,
        gamepadProfile: profile,
        gamepadLabel: label,
      }));
      showToast(`Mando ${label} conectado`, 2.5);
    };

    const onGamepadDisconnected = (ev: GamepadEvent) => {
      if (ev.gamepad && gamepadIndexRef.current === ev.gamepad.index) {
        gamepadIndexRef.current = null;
      }
      const remaining = selectActiveGamepad(navigator.getGamepads?.() ?? [], null);
      if (remaining) {
        const profile = detectGamepadProfile(remaining.id);
        const label = getGamepadDisplayName(profile);
        gamepadIndexRef.current = remaining.index;
        gamepadStatusRef.current = { connected: true, profile, label };
        setHud((prev) => ({
          ...prev,
          gamepadConnected: true,
          gamepadProfile: profile,
          gamepadLabel: label,
        }));
      } else {
        gamepadStatusRef.current = { connected: false, profile: 'generic', label: '' };
        setHud((prev) => ({
          ...prev,
          gamepadConnected: false,
          gamepadProfile: 'generic',
          gamepadLabel: '',
        }));
        showToast('Control desconectado', 2.0);
      }
    };

    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };

    const onPointerMouseClearGp = () => {
      clearGamepadMenuFocus();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointermove', onPointerMouseClearGp, { passive: true });
    window.addEventListener('blur', clearInputs);
    window.addEventListener('gamepadconnected', onGamepadConnected);
    window.addEventListener('gamepaddisconnected', onGamepadDisconnected);
    document.addEventListener('visibilitychange', clearInputs);
    document.addEventListener('fullscreenchange', onFullscreenChange);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointermove', onPointerMouseClearGp);
      window.removeEventListener('blur', clearInputs);
      window.removeEventListener('gamepadconnected', onGamepadConnected);
      window.removeEventListener('gamepaddisconnected', onGamepadDisconnected);
      document.removeEventListener('visibilitychange', clearInputs);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, [handleCycleCamera, handleCycleWeather, handleOpenMap, handleOpenSettings, handleToggleFullscreen, handleToggleMute, resetWorld, showToast, startGame, togglePause]);

  useEffect(() => {
    if (!hud.gamepadConnected) {
      clearGamepadMenuFocus();
      return;
    }
    const selector = settingsModalOpen
      ? '[data-gp-menu="graphics"]'
      : mapModalOpen
      ? null
      : hud.phase === 'title'
      ? '[data-gp-menu="title"]'
      : hud.phase === 'paused' || hud.phase === 'gameover'
      ? '[data-gp-menu="status"]'
      : missionBoardOpen
      ? '[data-gp-menu="mission-board"]'
      : null;

    if (!selector) {
      clearGamepadMenuFocus();
      return;
    }
    const raf = requestAnimationFrame(() => {
      const container = document.querySelector<HTMLElement>(selector);
      if (container) ensureDefaultGamepadFocus(container);
    });
    return () => cancelAnimationFrame(raf);
  }, [hud.gamepadConnected, hud.phase, mapModalOpen, missionBoardOpen, settingsModalOpen]);

  const actionsRef = useRef({
    startGame,
    togglePause,
    handleCycleCamera,
    handleOpenMap,
    resetWorld,
  });
  actionsRef.current = {
    startGame,
    togglePause,
    handleCycleCamera,
    handleOpenMap,
    resetWorld,
  };

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const isSoftwareGl = (() => {
      const probe = document.createElement('canvas').getContext('webgl2');
      if (!probe) return true;
      const ext = probe.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
      const gpu = String(probe.getParameter(param));
      probe.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();
    isSoftwareGlRef.current = isSoftwareGl;
    const initSettings = loadGraphicsSettings(isSoftwareGl);
    setGraphicsSettings(initSettings);
    graphicsSettingsRef.current = initSettings;
    budgetsRef.current = computeEffectiveBudgets(initSettings);

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    const baseDpr = isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(baseDpr * initSettings.resolutionScale);
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = !isSoftwareGl && budgetsRef.current.shadowMapSize > 0;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.setAttribute('data-testid', 'game-canvas');
    mount.appendChild(renderer.domElement);

    const onContextLost = (ev: Event) => {
      ev.preventDefault();
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);

    maxAnisotropyRef.current = renderer.capabilities.getMaxAnisotropy();

    const scene = new THREE.Scene();

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envRT = pmremGenerator.fromScene(roomEnv, 0.04);
    scene.environment = envRT.texture;
    roomEnv.dispose();
    pmremGenerator.dispose();

    const camera = new THREE.PerspectiveCamera(
      58,
      window.innerWidth / Math.max(1, window.innerHeight),
      0.5,
      2400
    );
    camera.position.set(45, 22, 48);

    const compressionCaps = detectTextureCompressionCaps(renderer);
    const weatherRig = createWeather3DRig(scene, isSoftwareGl);
    weatherRig.applyGraphicsSettings(budgetsRef.current, isSoftwareGl);
    const worldProps = createCaldasWorldProps3D(
      scene,
      Math.min(maxAnisotropyRef.current, initSettings.anisotropy),
      compressionCaps
    );
    worldPropsRef.current = worldProps;
    if (placesRef.current.length > 0) {
      worldProps.setLivePlaces(placesRef.current);
    }

    // Real Dynamic Vehicle Lighting Rig (illuminates asphalt, curbs, walls, trees & pedestrians!)
    const headlightLeft = new THREE.SpotLight(0xfff5d6, 0, 56, 0.52, 0.52, 1.35);
    const headlightRight = new THREE.SpotLight(0xfff5d6, 0, 56, 0.52, 0.52, 1.35);
    const headlightTargetL = new THREE.Object3D();
    const headlightTargetR = new THREE.Object3D();
    headlightLeft.target = headlightTargetL;
    headlightRight.target = headlightTargetR;
    scene.add(headlightLeft, headlightRight, headlightTargetL, headlightTargetR);

    const taillightGlow = new THREE.PointLight(0xff2828, 0, 15, 1.7);
    const sirenLightRed = new THREE.PointLight(0xef4444, 0, 26, 1.6);
    const sirenLightBlue = new THREE.PointLight(0x3b82f6, 0, 26, 1.6);
    scene.add(taillightGlow, sirenLightRed, sirenLightBlue);

    const particles3d = new ParticlePool3D(scene, 280);
    particles3dRef.current = particles3d;
    const bulletDecals3d = createBulletDecalPool3D(scene);
    bulletDecals3dRef.current = bulletDecals3d;

    const playerRig = createCharacterGroup({
      shirtColor: '#10b981',
      hairColor: '#111827',
      isPlayer: true,
      isSoftwareGl,
    });
    scene.add(playerRig.root);

    const ejectedNpcRig = createCharacterGroup({
      shirtColor: '#334155',
      hairColor: '#111827',
      isSoftwareGl,
    });
    ejectedNpcRig.root.visible = false;
    scene.add(ejectedNpcRig.root);

    const ejectedPoliceRig = createCharacterGroup({
      shirtColor: '#15803d',
      hairColor: '#111827',
      isPolice: true,
      isSoftwareGl,
    });
    ejectedPoliceRig.root.visible = false;
    scene.add(ejectedPoliceRig.root);

    const vehicleRigPool = new VehicleRigPool(isSoftwareGl);
    const pedRigPool = new CharacterRigPool(isSoftwareGl);
    const vehicleRigs = new Map<string, VehicleRig>();
    const pedRigs = new Map<string, CharacterRig>();

    const activeVehIds = new Set<string>();
    const activePedIds = new Set<string>();
    const _entityFrustum = new THREE.Frustum();
    const _entityProjMat = new THREE.Matrix4();
    const _entitySphere = new THREE.Sphere();

    const syncEntitiesToScene = (
      dt: number,
      timeSec: number,
      nightAmount: number,
      headlightsOn: boolean,
      prewarmAll = false,
      dynamicLodScale = 1.0
    ) => {
      const vehicles = vehiclesRef.current;
      const peds = pedestriansRef.current;
      const player = playerRef.current;
      const camX = camera.position.x;
      const camZ = camera.position.z;
      const gSettings = graphicsSettingsRef.current;
      const budgets = budgetsRef.current;
      const shadowsEnabled = !isSoftwareGl && budgets.shadowMapSize > 0;

      if (!prewarmAll) {
        camera.updateMatrixWorld();
        _entityProjMat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        _entityFrustum.setFromProjectionMatrix(_entityProjMat);
      }

      const lodScale = Math.max(0.65, Math.min(1.05, dynamicLodScale));
      const VEH_CULL_DIST_SQ = budgets.vehicleCullDistM * budgets.vehicleCullDistM;
      const vehLod1Dist = budgets.vehicleLod1DistM * lodScale;
      const vehLod2Dist = budgets.vehicleLod2DistM * lodScale;
      const VEH_LOD1_DIST_SQ = vehLod1Dist * vehLod1Dist;
      const VEH_LOD2_DIST_SQ = vehLod2Dist * vehLod2Dist;
      const VEH_SHADOW_DIST_SQ = 72 * 72;
      const VEH_DETAIL_DIST_SQ = 95 * 95;
      const PED_CULL_DIST_SQ = budgets.pedCullDistM * budgets.pedCullDistM;
      const pedLod1Dist = budgets.pedLod1DistM * lodScale;
      const PED_LOD1_DIST_SQ = pedLod1Dist * pedLod1Dist;
      const PED_SHADOW_DIST_SQ = 42 * 42;
      const PED_ANIM_DIST_SQ = Math.min(78 * 78, PED_LOD1_DIST_SQ + 25 * 25);

      activeVehIds.clear();
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i];
        activeVehIds.add(v.id);
        let rig = vehicleRigs.get(v.id);
        if (rig && rig.kind !== v.kind) {
          if (playerRig.root.parent === rig.driverSeatAnchor) {
            scene.add(playerRig.root);
          }
          vehicleRigs.delete(v.id);
          vehicleRigPool.release(rig);
          rig = undefined;
        }
        if (!rig) {
          rig = vehicleRigPool.acquire(v);
          vehicleRigs.set(v.id, rig);
          scene.add(rig.root);
        }

        const vx = lngToX(v.lng);
        const vz = latToZ(v.lat);
        const isPlayerVeh = v.occupiedBy === 'player';
        const dxCam = vx - camX;
        const dzCam = vz - camZ;
        const camDistSq = dxCam * dxCam + dzCam * dzCam;

        // Distance-cull far NPC vehicles hidden behind Caldas buildings & fog (bypassed during startup pre-warm)
        if (!prewarmAll && !isPlayerVeh && camDistSq > VEH_CULL_DIST_SQ) {
          if (rig.root.visible) rig.root.visible = false;
          continue;
        }

        const gy = groundHeightAtXZ(vx, vz);

        if (!prewarmAll && !isPlayerVeh) {
          _entitySphere.center.set(vx, gy + 1.1, vz);
          _entitySphere.radius = Math.max(2.6, v.lengthM * 0.78);
          if (!_entityFrustum.intersectsSphere(_entitySphere)) {
            if (rig.root.visible) rig.root.visible = false;
            continue;
          }
        }
        if (!rig.root.visible) rig.root.visible = true;

        const vehLod: 0 | 1 | 2 =
          !prewarmAll && !isPlayerVeh
            ? camDistSq > VEH_LOD2_DIST_SQ
              ? 2
              : camDistSq > VEH_LOD1_DIST_SQ
              ? 1
              : 0
            : 0;
        const useLod1 = vehLod > 0;
        setVehicleLodAndShadow(
          rig,
          vehLod,
          shadowsEnabled && vehLod === 0 && (isPlayerVeh || camDistSq < VEH_SHADOW_DIST_SQ)
        );

        // Sit tires cleanly flush on top of stratified road/plaza surface (+0.16m)
        rig.root.position.set(vx, gy + 0.16, vz);
        rig.root.rotation.y = -v.heading;

        if (vehLod === 2) {
          rig.chassisPivot.position.y = 0;
          rig.chassisPivot.rotation.z = 0;
          rig.chassisPivot.rotation.x = 0;
          continue;
        }

        if (vehLod === 0 && (isPlayerVeh || camDistSq < VEH_DETAIL_DIST_SQ)) {
          const spinDelta = (v.speed * dt) / rig.wheelRadius;
          if (spinDelta !== 0) {
            for (let w = 0; w < rig.wheels.length; w++) {
              rig.wheels[w].rotation.z -= spinDelta;
            }
          }
          for (let p = 0; p < rig.frontSteerPivots.length; p++) {
            rig.frontSteerPivots[p].rotation.y = THREE.MathUtils.damp(
              rig.frontSteerPivots[p].rotation.y,
              -v.steerAngle,
              14,
              dt
            );
          }
          if (rig.steeringWheel) {
            rig.steeringWheel.rotation.x = THREE.MathUtils.damp(
              rig.steeringWheel.rotation.x,
              v.steerAngle * 2.2,
              14,
              dt
            );
          }

          const slope = getTerrainSlopeXZ(vx, vz, v.heading);
          const targetPitchZ = THREE.MathUtils.clamp(slope.pitch + v.pitchImpulse, -0.32, 0.32);
          const targetRollX = THREE.MathUtils.clamp(slope.roll + (v.rollAngle ?? 0), -0.46, 0.46);
          rig.chassisPivot.position.y = THREE.MathUtils.damp(
            rig.chassisPivot.position.y,
            v.suspOffset ?? 0,
            16,
            dt
          );
          rig.chassisPivot.rotation.z = THREE.MathUtils.damp(rig.chassisPivot.rotation.z, targetPitchZ, 12, dt);
          rig.chassisPivot.rotation.x = THREE.MathUtils.damp(rig.chassisPivot.rotation.x, targetRollX, 12, dt);
        } else {
          rig.chassisPivot.position.y = 0;
          rig.chassisPivot.rotation.z = 0;
          rig.chassisPivot.rotation.x = 0;
        }

        const showNpcDriver = !useLod1 && v.occupiedBy === 'npc';
        if (rig.npcDriverSilhouette.visible !== showNpcDriver) {
          rig.npcDriverSilhouette.visible = showNpcDriver;
        }
        if (rig.driverDoorPivot) {
          rig.driverDoorPivot.rotation.y = useLod1 ? 0 : -(v.doorOpenAngle ?? 0);
        }

        updateVehicleDamageVisuals(rig, v);
        if (gSettings.particles && v.hp > 0 && v.hp < v.maxHp * 0.55 && phaseRef.current === 'playing') {
          v.smokeTimer -= dt;
          if (v.smokeTimer <= 0) {
            v.smokeTimer = v.hp < v.maxHp * 0.25 ? 0.07 : 0.16;
            const hoodX = vx + Math.cos(v.heading) * (v.lengthM * 0.34);
            const hoodZ = vz + Math.sin(v.heading) * (v.lengthM * 0.34);
            const hoodLL = metersXZToLatLng(hoodX, hoodZ);
            particles3d.spawn(
              hoodLL.lat,
              hoodLL.lng,
              (Math.random() - 0.5) * 1.4,
              (Math.random() - 0.5) * 1.4,
              0.9,
              3.2,
              v.hp < v.maxHp * 0.25 ? '#27272a' : '#71717a',
              'smoke'
            );
          }
        }

        const lightsActive =
          headlightsOn || (isPlayerVeh && headlightsManualRef.current) || v.sirenOn;
        rig.headlightLenses.emissiveIntensity = lightsActive ? 2.8 : 0.35;

        const isStoppedNpc = v.occupiedBy === 'npc' && Math.abs(v.speed) < 0.45 && v.hp > 0;
        const tlState = v.reversing ? 3 : v.braking || isStoppedNpc ? 2 : lightsActive ? 1 : 0;
        if (rig.lastTaillightState !== tlState) {
          rig.lastTaillightState = tlState;
          if (tlState === 3) {
            rig.taillightMat.color.setHex(0xfef3c7);
            rig.taillightMat.emissive.setHex(0xfde68a);
            rig.taillightMat.emissiveIntensity = 3.2;
          } else if (tlState === 2) {
            rig.taillightMat.color.setHex(0xef4444);
            rig.taillightMat.emissive.setHex(0xff1e1e);
            rig.taillightMat.emissiveIntensity = 3.8;
          } else if (tlState === 1) {
            rig.taillightMat.color.setHex(0xdc2626);
            rig.taillightMat.emissive.setHex(0xb91c1c);
            rig.taillightMat.emissiveIntensity = 1.4;
          } else {
            rig.taillightMat.color.setHex(0x991b1b);
            rig.taillightMat.emissive.setHex(0x7f1d1d);
            rig.taillightMat.emissiveIntensity = 0.25;
          }
        }

        if (rig.sirenRedMat && rig.sirenBlueMat) {
          if (v.sirenOn) {
            const flip = Math.sin(timeSec * 14) > 0;
            rig.sirenRedMat.emissiveIntensity = flip ? 4.4 : 0.2;
            rig.sirenBlueMat.emissiveIntensity = flip ? 0.2 : 4.4;
          } else {
            rig.sirenRedMat.emissiveIntensity = 0.2;
            rig.sirenBlueMat.emissiveIntensity = 0.2;
          }
        }

        const emState = v.hitFlash > 0 ? 2 : v.hp <= 0 ? 1 : 0;
        if (rig.lastEmissiveState !== emState) {
          rig.lastEmissiveState = emState;
          rig.bodyMat.emissive.setHex(emState === 2 ? 0xffffff : emState === 1 ? 0x3f3f46 : 0x000000);
          rig.bodyMat.emissiveIntensity = emState === 2 ? 0.65 : 0;
        }
      }

      for (const [id, rig] of vehicleRigs) {
        if (!activeVehIds.has(id)) {
          if (playerRig.root.parent === rig.driverSeatAnchor) {
            scene.add(playerRig.root);
          }
          vehicleRigs.delete(id);
          vehicleRigPool.release(rig);
        }
      }

      activePedIds.clear();
      for (let i = 0; i < peds.length; i++) {
        const ped = peds[i];
        activePedIds.add(ped.id);
        let rig = pedRigs.get(ped.id);
        const wantPolice = ped.role === 'police';
        if (rig && rig.isPolice !== wantPolice) {
          pedRigs.delete(ped.id);
          pedRigPool.release(rig);
          rig = undefined;
        }
        if (!rig) {
          rig = pedRigPool.acquire({
            shirtColor: ped.shirtColor,
            hairColor: ped.hairColor,
            isPolice: wantPolice,
          });
          pedRigs.set(ped.id, rig);
          scene.add(rig.root);
        }

        const px = lngToX(ped.lng);
        const pz = latToZ(ped.lat);
        const dxCam = px - camX;
        const dzCam = pz - camZ;
        const camDistSq = dxCam * dxCam + dzCam * dzCam;

        if (!prewarmAll && camDistSq > PED_CULL_DIST_SQ) {
          if (rig.root.visible) rig.root.visible = false;
          continue;
        }

        const gy = groundHeightAtXZ(px, pz);

        if (!prewarmAll) {
          _entitySphere.center.set(px, gy + 1.0, pz);
          _entitySphere.radius = 1.6;
          if (!_entityFrustum.intersectsSphere(_entitySphere)) {
            if (rig.root.visible) rig.root.visible = false;
            continue;
          }
        }
        if (!rig.root.visible) rig.root.visible = true;

        const pedLod1 = !prewarmAll && camDistSq > PED_LOD1_DIST_SQ;
        setCharacterLodAndShadow(
          rig,
          pedLod1 ? 1 : 0,
          shadowsEnabled && camDistSq < PED_SHADOW_DIST_SQ
        );

        rig.root.position.set(px, gy + 0.14, pz);
        rig.root.rotation.y = -ped.heading;

        if (ped.state === 'ko') {
          setCharacterLodAndShadow(rig, 0, shadowsEnabled && camDistSq < PED_SHADOW_DIST_SQ);
          rig.bodyPivot.rotation.z = -Math.PI / 2;
          rig.bodyPivot.position.y = 0.24;
          rig.legL.rotation.z = 0;
          rig.legR.rotation.z = 0;
          rig.armL.rotation.z = 0;
          rig.armR.rotation.z = 0;
        } else if (!pedLod1 && camDistSq < PED_ANIM_DIST_SQ) {
          rig.bodyPivot.rotation.z = 0;
          const amp = ped.state === 'flee' ? 0.72 : 0.45;
          const s = Math.sin(ped.walkPhase);
          rig.legL.rotation.z = s * amp;
          rig.legR.rotation.z = -s * amp;
          rig.armL.rotation.z = -s * amp * 0.85;
          rig.armR.rotation.z = s * amp * 0.85;
          rig.bodyPivot.position.y = Math.abs(s) * 0.05;
        } else {
          rig.bodyPivot.rotation.z = 0;
          rig.bodyPivot.position.y = 0;
        }

        const hitOn = ped.hitFlash > 0;
        if (rig.lastEmissiveActive !== hitOn) {
          rig.lastEmissiveActive = hitOn;
          rig.shirtMat.emissive.setHex(hitOn ? 0xffffff : 0x000000);
          rig.shirtMat.emissiveIntensity = hitOn ? 0.75 : 0;
        }
      }

      for (const [id, rig] of pedRigs) {
        if (!activePedIds.has(id)) {
          pedRigs.delete(id);
          pedRigPool.release(rig);
        }
      }

      const activeSeatedVeh = player.vehicleId
        ? vehicles.find((v) => v.id === player.vehicleId) ?? null
        : null;
      const activeSeatedRig = activeSeatedVeh ? vehicleRigs.get(activeSeatedVeh.id) ?? null : null;
      const activeHijack = hijackSeqRef.current;

      if (activeSeatedVeh && activeSeatedRig) {
        if (playerRig.root.parent !== activeSeatedRig.driverSeatAnchor) {
          activeSeatedRig.driverSeatAnchor.add(playerRig.root);
        }
        setCharacterLodAndShadow(playerRig, 0, false);
        applyCharacterSeatedPose(playerRig, activeSeatedRig.kind, activeSeatedVeh.steerAngle);
        playerRig.root.visible = cameraPresetRef.current !== 'hood';
      } else if (activeHijack && activeHijack.playerAttachedToSeat) {
        const hijackRig = vehicleRigs.get(activeHijack.vehicleId) ?? null;
        if (hijackRig) {
          if (playerRig.root.parent !== hijackRig.driverSeatAnchor) {
            hijackRig.driverSeatAnchor.add(playerRig.root);
          }
          setCharacterLodAndShadow(playerRig, 0, false);
          applyCharacterSeatedPose(playerRig, hijackRig.kind, 0);
          playerRig.root.visible = true;
        }
      } else {
        if (playerRig.root.parent !== scene) {
          scene.add(playerRig.root);
        }
        setCharacterLodAndShadow(playerRig, 0, shadowsEnabled);
        resetCharacterStandingPose(playerRig);
        playerRig.root.visible = true;

        const px = lngToX(player.lng);
        const pz = latToZ(player.lat);
        const pgy = groundHeightAtXZ(px, pz);
        const jumpY = activeHijack ? 0 : (player.verticalY ?? 0);
        playerRig.root.position.set(px, pgy + 0.14 + jumpY, pz);
        playerRig.root.rotation.y = -player.heading;
        playerRig.shadowMesh.position.y = 0.02 - jumpY;
        const shadowScale = Math.max(0.45, 1 - jumpY * 0.35);
        playerRig.shadowMesh.scale.set(0.95 * shadowScale, 1, 0.95 * shadowScale);

        if (activeHijack) {
          applyCharacterHijackPose(playerRig, activeHijack.pose, activeHijack.posePhase01);
        } else if ((player.equippedWeapon ?? 'unarmed') === 'pistol') {
          const movingRatio = Math.min(1, player.speed / 6.5);
          const wVis = weaponVisualStateRef.current;
          applyCharacterAimPose(
            playerRig,
            wVis.aimPitch,
            movingRatio,
            player.walkPhase,
            wVis.isAiming,
            wVis.recoil01,
            wVis.muzzleFlashActive,
            jumpY
          );
        } else {
          const movingRatio = Math.min(1, player.speed / 6.5);
          const s = Math.sin(player.walkPhase);
          playerRig.legL.rotation.z = jumpY > 0.1 ? 0.32 : s * 0.65 * movingRatio;
          playerRig.legR.rotation.z = jumpY > 0.1 ? -0.28 : -s * 0.65 * movingRatio;
          playerRig.armL.rotation.z = jumpY > 0.1 ? -0.45 : -s * 0.58 * movingRatio;
          playerRig.armR.rotation.z = jumpY > 0.1 ? 0.45 : s * 0.58 * movingRatio;
          playerRig.bodyPivot.position.y = jumpY > 0.1 ? 0 : Math.abs(s) * 0.07 * movingRatio;
        }
      }

      const ejected = activeHijack?.ejectedDriver;
      if (ejected && ejected.active) {
        const showPolice = ejected.role === 'police';
        const showRig = showPolice ? ejectedPoliceRig : ejectedNpcRig;
        const hideRig = showPolice ? ejectedNpcRig : ejectedPoliceRig;
        if (hideRig.root.visible) hideRig.root.visible = false;
        showRig.root.visible = true;
        setCharacterLodAndShadow(showRig, 0, shadowsEnabled);
        if (!showPolice) {
          showRig.shirtMat.color.set(ejected.shirtColor);
        }
        const egy = groundHeightAtXZ(ejected.x, ejected.z);
        showRig.root.position.set(ejected.x, egy + 0.14, ejected.z);
        showRig.root.rotation.y = -ejected.heading;
        applyEjectedDriverPose(showRig, ejected.pitchRad, ejected.flailPhase);
      } else {
        if (ejectedNpcRig.root.visible) ejectedNpcRig.root.visible = false;
        if (ejectedPoliceRig.root.visible) ejectedPoliceRig.root.visible = false;
      }

      const pHitOn = player.hitFlash > 0;
      if (playerRig.lastEmissiveActive !== pHitOn) {
        playerRig.lastEmissiveActive = pHitOn;
        playerRig.shirtMat.emissive.setHex(pHitOn ? 0xef4444 : 0x000000);
        playerRig.shirtMat.emissiveIntensity = pHitOn ? 0.8 : 0;
      }

      // -----------------------------------------------------------------------
      // REAL DYNAMIC VEHICLE SPOTLIGHTS, BRAKE GLOW & POLICE SIREN BOUNCE LIGHTS
      // -----------------------------------------------------------------------
      if (gSettings.dynamicLights && activeSeatedVeh) {
        const ax = lngToX(activeSeatedVeh.lng);
        const az = latToZ(activeSeatedVeh.lat);
        const agy = groundHeightAtXZ(ax, az);
        const fx = Math.cos(activeSeatedVeh.heading);
        const fz = Math.sin(activeSeatedVeh.heading);
        const rx = -fz;
        const rz = fx;
        const halfL = activeSeatedVeh.lengthM * 0.5;
        const lampHalfW = activeSeatedVeh.kind === 'moto' ? 0.0 : activeSeatedVeh.widthM * 0.34;
        const lampH = activeSeatedVeh.kind === 'chiva' ? 0.92 : 0.72;

        const beamPower =
          !headlightsManualRef.current
            ? 0
            : nightAmount > 0.1 || headlightsOn
            ? 24 + nightAmount * 36
            : 7.5;

        const lx = ax + fx * (halfL + 0.15) - rx * lampHalfW;
        const lz = az + fz * (halfL + 0.15) - rz * lampHalfW;
        const rxPos = ax + fx * (halfL + 0.15) + rx * lampHalfW;
        const rzPos = az + fz * (halfL + 0.15) + rz * lampHalfW;

        headlightLeft.position.set(lx, agy + lampH, lz);
        headlightTargetL.position.set(lx + fx * 22 - rx * 1.1, agy + 0.05, lz + fz * 22 - rz * 1.1);
        headlightTargetL.updateMatrixWorld();
        headlightLeft.intensity = activeSeatedVeh.kind === 'moto' ? beamPower * 1.35 : beamPower;

        if (activeSeatedVeh.kind === 'moto') {
          headlightRight.intensity = 0;
        } else {
          headlightRight.position.set(rxPos, agy + lampH, rzPos);
          headlightTargetR.position.set(rxPos + fx * 22 + rx * 1.1, agy + 0.05, rzPos + fz * 22 + rz * 1.1);
          headlightTargetR.updateMatrixWorld();
          headlightRight.intensity = beamPower;
        }

        const braking = Boolean(activeSeatedVeh.braking);
        const tailPower = braking
          ? 8.5 + nightAmount * 9.0
          : nightAmount > 0.12 || headlightsOn
          ? 2.2 + nightAmount * 5.0
          : 0;
        taillightGlow.position.set(ax - fx * (halfL + 0.45), agy + 0.8, az - fz * (halfL + 0.45));
        taillightGlow.intensity = tailPower;
      } else {
        headlightLeft.intensity = 0;
        headlightRight.intensity = 0;
        taillightGlow.intensity = 0;
      }

      // Snap dynamic red/blue police strobe lights to the closest active siren patrol car
      let bestSirenVeh: Vehicle | null = null;
      let bestSirenDistSq = 90 * 90;
      const pX = lngToX(player.lng);
      const pZ = latToZ(player.lat);
      if (gSettings.dynamicLights) {
        for (let i = 0; i < vehicles.length; i++) {
          const v = vehicles[i];
          if (!v.sirenOn || v.hp <= 0) continue;
          const dx = lngToX(v.lng) - pX;
          const dz = latToZ(v.lat) - pZ;
          const dSq = dx * dx + dz * dz;
          if (dSq < bestSirenDistSq) {
            bestSirenDistSq = dSq;
            bestSirenVeh = v;
          }
        }
      }
      if (gSettings.dynamicLights && bestSirenVeh) {
        const sx = lngToX(bestSirenVeh.lng);
        const sz = latToZ(bestSirenVeh.lat);
        const sgy = groundHeightAtXZ(sx, sz);
        const flip = Math.sin(timeSec * 14) > 0;
        const strobePower = 10 + nightAmount * 18;
        sirenLightRed.position.set(sx - 0.35, sgy + 2.15, sz);
        sirenLightBlue.position.set(sx + 0.35, sgy + 2.15, sz);
        sirenLightRed.intensity = flip ? strobePower : 0;
        sirenLightBlue.intensity = flip ? 0 : strobePower;
      } else if (sirenLightRed.intensity !== 0 || sirenLightBlue.intensity !== 0) {
        sirenLightRed.intensity = 0;
        sirenLightBlue.intensity = 0;
      }
    };

    // Pre-create all vehicle/ped rigs and compile EVERY shader program once at startup
    // with invariant light counts so boarding/exiting/braking/rain/GPS NEVER trigger a shader compile stall!
    syncEntitiesToScene(0, 0, 0, false, true);
    if (!isSoftwareGl) {
      worldProps.setPrewarmVisibility(true);
      weatherRig.setPrewarmVisibility(true);
      particles3d.setPrewarmVisibility(true);
      renderer.compile(scene, camera);
      worldProps.setPrewarmVisibility(false);
      weatherRig.setPrewarmVisibility(false);
      particles3d.setPrewarmVisibility(false);
    }

    const canvasEl = renderer.domElement;
    const onMouseDown = (e: MouseEvent) => {
      if (phaseRef.current !== 'playing' || mapModalOpenRef.current || settingsModalOpenRef.current) return;
      audioRef.current.unlock();
      if (weaponWheelRef.current.open) return;
      if (e.button === 2) {
        aimMouseHeldRef.current = true;
      } else if (e.button === 0) {
        if (!playerRef.current.vehicleId && (playerRef.current.equippedWeapon ?? 'unarmed') === 'pistol') {
          fireMouseHeldRef.current = true;
          fireJustPressedRef.current = true;
        }
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 2) {
        aimMouseHeldRef.current = false;
      } else if (e.button === 0) {
        fireMouseHeldRef.current = false;
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (phaseRef.current !== 'playing' || mapModalOpenRef.current || settingsModalOpenRef.current) return;
      audioRef.current.unlock();
      if (e.button === 1) {
        e.preventDefault();
        lookBehindRef.current = true;
        return;
      }
      if (weaponWheelRef.current.open) return;
      draggingLookRef.current = { active: true, lastX: e.clientX, lastY: e.clientY, movedDist: 0 };
    };
    const onPointerMove = (e: PointerEvent) => {
      if (phaseRef.current !== 'playing' || mapModalOpenRef.current || settingsModalOpenRef.current) return;
      if (weaponWheelRef.current.open) {
        const wState = weaponWheelRef.current;
        if (document.pointerLockElement === canvasEl) {
          wState.dx = THREE.MathUtils.clamp(wState.dx + (e.movementX || 0) * 0.65, -95, 95);
          wState.dy = THREE.MathUtils.clamp(wState.dy + (e.movementY || 0) * 0.65, -95, 95);
        } else {
          wState.dx = THREE.MathUtils.clamp(e.clientX - window.innerWidth * 0.5, -95, 95);
          wState.dy = THREE.MathUtils.clamp(e.clientY - window.innerHeight * 0.5, -95, 95);
        }
        wState.selected = selectWeaponFromWheelVector(wState.dx / 95, wState.dy / 95, wState.selected, 0.22);
        const nowMs = performance.now();
        if (nowMs - wState.lastSyncMs >= 30) {
          wState.lastSyncMs = nowMs;
          setWeaponWheelUi({
            open: true,
            selected: wState.selected,
            dx: wState.dx,
            dy: wState.dy,
            ammo: playerRef.current.pistolAmmo ?? PISTOL_MAG_SIZE,
            magSize: playerRef.current.pistolMagSize ?? PISTOL_MAG_SIZE,
          });
        }
        return;
      }
      if (document.pointerLockElement === canvasEl) {
        const mx = e.movementX || 0;
        const my = e.movementY || 0;
        if (mx !== 0 || my !== 0) {
          userOrbitOffsetRef.current = normalizeAngle(userOrbitOffsetRef.current + mx * 0.0038);
          cameraPitchRef.current = THREE.MathUtils.clamp(cameraPitchRef.current + my * 0.0026, -0.06, 0.78);
          orbitIdleTimeRef.current = 0;
        }
        return;
      }
      if (!draggingLookRef.current.active) return;
      const dx = e.clientX - draggingLookRef.current.lastX;
      const dy = e.clientY - draggingLookRef.current.lastY;
      draggingLookRef.current.lastX = e.clientX;
      draggingLookRef.current.lastY = e.clientY;
      draggingLookRef.current.movedDist += Math.hypot(dx, dy);
      if (dx !== 0 || dy !== 0) {
        userOrbitOffsetRef.current = normalizeAngle(userOrbitOffsetRef.current + dx * 0.0055);
        cameraPitchRef.current = THREE.MathUtils.clamp(cameraPitchRef.current + dy * 0.003, -0.06, 0.78);
        orbitIdleTimeRef.current = 0;
      }
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.button === 1) {
        lookBehindRef.current = false;
      } else if (e.button === 2) {
        aimMouseHeldRef.current = false;
      } else if (e.button === 0) {
        fireMouseHeldRef.current = false;
      }
      const wasClick = draggingLookRef.current.active && draggingLookRef.current.movedDist < 5;
      draggingLookRef.current.active = false;
      if (
        wasClick &&
        e.button === 0 &&
        phaseRef.current === 'playing' &&
        !weaponWheelRef.current.open &&
        !mapModalOpenRef.current &&
        !settingsModalOpenRef.current &&
        document.pointerLockElement !== canvasEl
      ) {
        try {
          const maybePromise = canvasEl.requestPointerLock?.() as unknown as Promise<void> | undefined;
          if (maybePromise && typeof maybePromise.catch === 'function') {
            maybePromise.catch(() => undefined);
          }
        } catch {
          // Ignore if PointerLock is blocked by container sandbox
        }
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (phaseRef.current !== 'playing' || mapModalOpenRef.current || settingsModalOpenRef.current) return;
      e.preventDefault();
      cameraZoomOffsetRef.current = THREE.MathUtils.clamp(
        cameraZoomOffsetRef.current + e.deltaY * 0.0035,
        -1.8,
        4.2
      );
    };
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    canvasEl.addEventListener('mousedown', onMouseDown);
    canvasEl.addEventListener('pointerdown', onPointerDown);
    canvasEl.addEventListener('wheel', onWheel, { passive: false });
    canvasEl.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);

    let vpW = window.innerWidth;
    let vpH = Math.max(1, window.innerHeight);

    const onResize = () => {
      vpW = window.innerWidth;
      vpH = Math.max(1, window.innerHeight);
      camera.aspect = vpW / vpH;
      camera.updateProjectionMatrix();
      renderer.setSize(vpW, vpH);
      renderer.render(scene, camera);
    };
    window.addEventListener('resize', onResize);

    const _camDesired = new THREE.Vector3();
    const _lookTarget = new THREE.Vector3();
    const _targetWorld = new THREE.Vector3();
    const _projVec = new THREE.Vector3();
    const _camFwd = new THREE.Vector3();
    const _pedDir = new THREE.Vector3();
    const _muzzleWorld = new THREE.Vector3();
    const _pxzScratch = { x: 0, z: 0 };
    const _nearbyRingScratch = { x: 0, z: 0 };
    const _talkingCandidates: Array<{ ped: Pedestrian; x: number; y: number; dist: number }> = [];

    let frameId = 0;
    let disposed = false;
    let lastTime = performance.now();
    let hudSyncAcc = 0;
    let telemetrySyncAcc = 0;
    let fpsEma = 60;
    let dynamicLodScale = 1.0;
    let shadowFrameCounter = 0;
    let lastAppliedSettingsKey = '';
    let lastCommittedHud: HudSnapshot = INITIAL_HUD;

    // Weapon combat state tracked across frames with zero heap allocations
    let weaponCooldown = 0;
    let reloadTimer = 0;
    let recoilTimer = 0;
    let muzzleFlashTimer = 0;
    let aimHoldTimer = 0;
    let crosshairSpread = 0;
    let hitMarkerTimer = 0;
    let hitMarkerKill = false;
    let isAimingNow = false;
    let prevGpTriggerFire = false;
    let prevLbHeld = false;

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) {
          if (sync) gl.deleteSync(sync);
          return;
        }
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 20);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    const tick = () => {
      if (disposed) return;

      const now = performance.now();
      const gSettings = graphicsSettingsRef.current;
      const budgets = budgetsRef.current;
      if (!isSoftwareGl && gSettings.fpsCap > 0) {
        const minIntervalMs = 1000 / gSettings.fpsCap;
        if (now - lastTime < minIntervalMs - 1.5) {
          frameId = requestAnimationFrame(tick);
          return;
        }
      }

      const rawDtMs = now - lastTime;
      const rawDt = rawDtMs / 1000;
      lastTime = now;
      const dt = Math.min(Math.max(rawDt, 0.001), 0.05);
      const timeSec = now / 1000;
      if (rawDtMs > 0) {
        fpsEma = fpsEma * 0.9 + Math.min(240, 1000 / rawDtMs) * 0.1;
      }
      if (!isSoftwareGl) {
        if (fpsEma < 44) {
          dynamicLodScale = Math.max(0.68, dynamicLodScale - dt * 0.14);
        } else if (fpsEma > 54) {
          dynamicLodScale = Math.min(1.0, dynamicLodScale + dt * 0.12);
        }
      }

      // Apply changed graphics options live with zero WebGL context recreation
      const settingsKey = `${gSettings.resolutionScale}|${gSettings.viewDistanceM}|${gSettings.lodBias}|${gSettings.shadows}|${gSettings.anisotropy}|${gSettings.particles}|${gSettings.dynamicLights}`;
      if (settingsKey !== lastAppliedSettingsKey) {
        lastAppliedSettingsKey = settingsKey;
        telemetrySyncAcc = 0.4;
        renderer.setPixelRatio(baseDpr * gSettings.resolutionScale);
        renderer.setSize(vpW, vpH);
        const shadowsActive = !isSoftwareGl && budgets.shadowMapSize > 0;
        if (renderer.shadowMap.enabled !== shadowsActive) {
          renderer.shadowMap.enabled = shadowsActive;
        }
        weatherRig.applyGraphicsSettings(budgets, isSoftwareGl);
        worldProps.setTextureAnisotropy(gSettings.anisotropy);
      }

      const phase = phaseRef.current;
      const player = playerRef.current;
      const vehicles = vehiclesRef.current;
      const peds = pedestriansRef.current;
      const missions = missionsRef.current;
      const weather = weatherRef.current;

      const interactEdge = justPressedRef.current.interact;
      const honkEdge = justPressedRef.current.honk;
      const missionEdge = justPressedRef.current.mission;
      const jumpEdge = justPressedRef.current.jump;
      justPressedRef.current.interact = false;
      justPressedRef.current.honk = false;
      justPressedRef.current.mission = false;
      justPressedRef.current.jump = false;

      // Poll Xbox / PlayStation / Nintendo Switch Pro controllers via standard Gamepad API
      const rawPads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
      const activePad = selectActiveGamepad(rawPads, gamepadIndexRef.current);
      if (activePad) {
        gamepadIndexRef.current = activePad.index;
      }
      const gp = decodeGamepad(activePad);
      const gpEdges = stepGamepadEdges(gamepadEdgeTrackerRef.current, gp);
      gamepadStatusRef.current = {
        connected: gp.connected,
        profile: gp.profile,
        label: gp.connected ? gp.displayName : '',
      };
      if (
        gp.connected !== lastCommittedHud.gamepadConnected ||
        gp.profile !== lastCommittedHud.gamepadProfile
      ) {
        hudSyncAcc = 0.2;
      }

      const inMenuContext =
        settingsModalOpenRef.current ||
        mapModalOpenRef.current ||
        phase === 'title' ||
        phase === 'paused' ||
        phase === 'gameover' ||
        (phase === 'playing' && missionBoardOpenRef.current);

      const gpUsingLook =
        !inMenuContext &&
        !weaponWheelRef.current.open &&
        gp.connected &&
        (Math.abs(gp.lookX) > 0.02 || Math.abs(gp.lookY) > 0.02);
      if (gpUsingLook) {
        userOrbitOffsetRef.current = normalizeAngle(userOrbitOffsetRef.current + gp.lookX * 2.65 * dt);
        cameraPitchRef.current = THREE.MathUtils.clamp(cameraPitchRef.current + gp.lookY * 1.55 * dt, -0.06, 0.78);
        orbitIdleTimeRef.current = 0;
      } else if (!draggingLookRef.current.active) {
        orbitIdleTimeRef.current = Math.min(10, orbitIdleTimeRef.current + dt);
      }

      // Gamepad LB / L1 / Switch L holds open the circular Weapon Wheel and chooses via Right Stick
      if (phase === 'playing' && !inMenuContext && gp.connected) {
        const lbNow = Boolean(gp.buttons.lb);
        if (lbNow && !prevLbHeld && !weaponWheelRef.current.open) {
          const curW = player.equippedWeapon ?? 'unarmed';
          const initDx = curW === 'pistol' ? 46 : -46;
          weaponWheelRef.current = {
            open: true,
            selected: curW,
            dx: initDx,
            dy: 0,
            lastSyncMs: now,
          };
          setMissionBoardOpen(false);
          setWeaponWheelUi({
            open: true,
            selected: curW,
            dx: initDx,
            dy: 0,
            ammo: player.pistolAmmo ?? PISTOL_MAG_SIZE,
            magSize: player.pistolMagSize ?? PISTOL_MAG_SIZE,
          });
        } else if (weaponWheelRef.current.open && lbNow) {
          const wState = weaponWheelRef.current;
          if (Math.abs(gp.lookX) > 0.14 || Math.abs(gp.lookY) > 0.14) {
            wState.dx = gp.lookX * 90;
            wState.dy = gp.lookY * 90;
            wState.selected = selectWeaponFromWheelVector(gp.lookX, gp.lookY, wState.selected, 0.22);
          }
          if (now - wState.lastSyncMs >= 30) {
            wState.lastSyncMs = now;
            setWeaponWheelUi({
              open: true,
              selected: wState.selected,
              dx: wState.dx,
              dy: wState.dy,
              ammo: player.pistolAmmo ?? PISTOL_MAG_SIZE,
              magSize: player.pistolMagSize ?? PISTOL_MAG_SIZE,
            });
          }
        } else if (weaponWheelRef.current.open && !lbNow && !keysHeldRef.current['Tab']) {
          const chosen = weaponWheelRef.current.selected;
          weaponWheelRef.current.open = false;
          if ((player.equippedWeapon ?? 'unarmed') !== chosen) {
            player.equippedWeapon = chosen;
            audioRef.current.playWeaponSwitch();
          }
          setWeaponWheelUi((prev) => ({ ...prev, open: false, selected: chosen }));
        }
        prevLbHeld = lbNow;
      } else {
        prevLbHeld = false;
      }

      if (gp.connected) {
        const navEv = inMenuContext
          ? stepGamepadMenuNav(gamepadMenuRepeaterRef.current, gp, gpEdges, now, {
              allowStickNav: !mapModalOpenRef.current && phase !== 'playing',
            })
          : null;

        if (settingsModalOpenRef.current && navEv) {
          if (navEv.back || navEv.start) {
            setSettingsModalOpen(false);
          } else if (navEv.altX) {
            document.querySelector<HTMLElement>('[data-gp-menu="graphics"] [data-gp-action="reset"]')?.click();
          } else if (navEv.altY) {
            document.querySelector<HTMLElement>('[data-gp-menu="graphics"] [data-fullscreen-toggle="true"]')?.click();
          } else if (navEv.dir || navEv.confirm) {
            const container = document.querySelector<HTMLElement>('[data-gp-menu="graphics"]');
            if (container) applyGamepadMenuEventToDom(container, navEv);
          }
        } else if (mapModalOpenRef.current && navEv) {
          if (navEv.back || navEv.start) {
            setMapModalOpen(false);
          } else {
            const zoomDelta = gp.throttle - gp.brake - gp.lookY * 0.9;
            const hasActivity =
              Boolean(navEv.dir || navEv.confirm || navEv.altX || navEv.altY || navEv.lb || navEv.rb) ||
              Math.abs(gp.moveX) > 0.02 ||
              Math.abs(gp.moveY) > 0.02 ||
              Math.abs(zoomDelta) > 0.02;
            if (hasActivity) {
              window.dispatchEvent(
                new CustomEvent('caldas:gp-map-control', {
                  detail: {
                    ev: navEv,
                    panX: gp.moveX,
                    panY: gp.moveY,
                    zoomDelta,
                    dt,
                  },
                })
              );
            }
          }
        } else if (phase === 'title' && navEv) {
          const container = document.querySelector<HTMLElement>('[data-gp-menu="title"]');
          if (navEv.dir || navEv.confirm) {
            if (container) applyGamepadMenuEventToDom(container, navEv);
          } else if (navEv.start) {
            const focused = container?.querySelector<HTMLElement>('[data-gp-focused="true"]');
            if (focused) focused.click();
            else actionsRef.current.startGame(true);
          }
        } else if (phase === 'paused' && navEv) {
          if (navEv.start || navEv.back) {
            actionsRef.current.togglePause();
          } else if (navEv.dir || navEv.confirm) {
            const container = document.querySelector<HTMLElement>('[data-gp-menu="status"]');
            if (container) applyGamepadMenuEventToDom(container, navEv);
          }
        } else if (phase === 'gameover' && navEv) {
          const container = document.querySelector<HTMLElement>('[data-gp-menu="status"]');
          if (navEv.dir || navEv.confirm) {
            if (container) applyGamepadMenuEventToDom(container, navEv);
          } else if (navEv.start) {
            const focused = container?.querySelector<HTMLElement>('[data-gp-focused="true"]');
            if (focused) focused.click();
            else actionsRef.current.resetWorld('playing');
          }
        } else if (phase === 'playing') {
          if (missionBoardOpenRef.current && navEv) {
            if (navEv.back) {
              setMissionBoardOpen(false);
            } else if (navEv.dir || navEv.confirm) {
              const container = document.querySelector<HTMLElement>('[data-gp-menu="mission-board"]');
              if (container) applyGamepadMenuEventToDom(container, navEv);
            }
          }

          if (gpEdges.start) {
            actionsRef.current.togglePause();
          } else if (gpEdges.back) {
            actionsRef.current.handleCycleCamera();
          } else if (gpEdges.dpadRight && !missionBoardOpenRef.current) {
            actionsRef.current.handleOpenMap();
          } else if (gpEdges.dpadLeft && !missionBoardOpenRef.current) {
            headlightsManualRef.current = !headlightsManualRef.current;
            showToast(headlightsManualRef.current ? 'Luces: Encendidas' : 'Luces: Apagadas', 1.5);
          }
          if (!missionBoardOpenRef.current) {
            if (gp.buttons.dpadUp) {
              cameraZoomOffsetRef.current = THREE.MathUtils.clamp(cameraZoomOffsetRef.current - 2.2 * dt, -1.8, 4.2);
            }
            if (gp.buttons.dpadDown) {
              cameraZoomOffsetRef.current = THREE.MathUtils.clamp(cameraZoomOffsetRef.current + 2.2 * dt, -1.8, 4.2);
            }
          }
        }
      }

      if (toastRef.current) {
        toastRef.current.timer -= dt;
        if (toastRef.current.timer <= 0) toastRef.current = null;
      }
      if (vehicleBannerRef.current) {
        vehicleBannerRef.current.timer -= dt;
        if (vehicleBannerRef.current.timer <= 0) vehicleBannerRef.current = null;
      }
      if (zoneBannerRef.current) {
        zoneBannerRef.current.timer -= dt;
        if (zoneBannerRef.current.timer <= 0) zoneBannerRef.current = null;
      }
      if (traumaRef.current > 0) {
        traumaRef.current = Math.max(0, traumaRef.current - dt * 2.2);
      }

      const wMods = getWeatherModifiers(weather);

      if (phase === 'title') {
        stepTrafficAI(vehicles, player, 1.0, dt * 0.85, timeSec);
        stepPedestrians(peds, player, vehicles, dt * 0.85, timeSec);
        const orbitAngle = timeSec * 0.14 + 0.55;
        const rad = 64;
        _targetWorld.set(-14, 6, 0);
        _camDesired.set(Math.cos(orbitAngle) * rad, 22, Math.sin(orbitAngle) * rad);
        camera.position.lerp(_camDesired, Math.min(1, dt * 3));
        camera.lookAt(_targetWorld);
      } else if (phase === 'playing') {
        const modalPaused = mapModalOpenRef.current || settingsModalOpenRef.current;
        if (!modalPaused) {
          elapsedSecRef.current += dt;
        }

        let simDt = modalPaused ? 0 : dt;
        if (hitstopTimerRef.current > 0 && !modalPaused) {
          hitstopTimerRef.current = Math.max(0, hitstopTimerRef.current - dt);
          simDt = 0;
        }

        if (simDt > 0) {
          const keys = keysHeldRef.current;
          const menuSuppressesGameplay = missionBoardOpenRef.current;
          const sprintHeld = Boolean(
            keys['ShiftLeft'] ||
              keys['ShiftRight'] ||
              (!menuSuppressesGameplay &&
                (gp.buttons.sprintOrAlt || gp.buttons.l3))
          );
          const handbrakeHeld = Boolean(
            keys['Space'] ||
              (!menuSuppressesGameplay &&
                (gp.buttons.jumpOrHandbrake || gp.buttons.rb || gp.buttons.sprintOrAlt))
          );
          const input: InputSnapshot = {
            up: Boolean(keys['KeyW'] || keys['ArrowUp']),
            down: Boolean(keys['KeyS'] || keys['ArrowDown']),
            left: Boolean(keys['KeyA'] || keys['ArrowLeft']),
            right: Boolean(keys['KeyD'] || keys['ArrowRight']),
            analogMoveX: menuSuppressesGameplay ? 0 : gp.moveX,
            analogMoveY: menuSuppressesGameplay ? 0 : gp.moveY,
            sprintOrBrake: sprintHeld || handbrakeHeld,
            sprint: sprintHeld,
            handbrake: handbrakeHeld,
            jumpJustPressed: jumpEdge || (!menuSuppressesGameplay && !player.vehicleId && gpEdges.jumpOrHandbrake),
            interactJustPressed: interactEdge || (!menuSuppressesGameplay && gpEdges.boardVehicle),
            honkJustPressed: honkEdge || (!menuSuppressesGameplay && gpEdges.l3),
            missionJustPressed: missionEdge || (!menuSuppressesGameplay && gpEdges.missionOrBack),
          };

          const weatherRes = stepWeather(weather, simDt);
          if (weatherRes.thunderTriggered) {
            audioRef.current.playThunder();
          }

          if (input.interactJustPressed && !hijackSeqRef.current) {
            if (player.vehicleId) {
              exitVehicle(player, vehicles);
              vehicleBannerRef.current = null;
              steerInputRef.current = 0;
              audioRef.current.playDoorClose();
            } else {
              const targetVeh = findNearestStealableVehicle(player.lat, player.lng, vehicles);
              if (targetVeh) {
                const seq = startHijackSequence(player, targetVeh);
                if (seq) {
                  hijackSeqRef.current = seq;
                  steerInputRef.current = 0;
                } else {
                  showToast('Vehículo inutilizado', 1.6);
                }
              }
            }
          }

          if (hijackSeqRef.current) {
            const seq = hijackSeqRef.current;
            const targetVeh = vehicles.find((v) => v.id === seq.vehicleId) ?? null;
            const seqRes = stepHijackSequence(seq, player, targetVeh, peds, simDt, {
              onDoorForce: () => {
                audioRef.current.playDoorForce();
                if (gp.connected) triggerGamepadRumble(gp.index, 95, 0.35, 0.15);
              },
              onDoorOpen: (_v, forced) => {
                audioRef.current.playDoorOpen(forced);
              },
              onDoorClose: () => {
                audioRef.current.playDoorClose();
              },
              onOwnerEjected: () => {
                audioRef.current.playNpcHonk(4);
              },
              onComplete: (v, hadDriver) => {
                stolenCountRef.current += 1;
                steerInputRef.current = 0;
                audioRef.current.playHijack();
                vehicleBannerRef.current = {
                  info: {
                    name: v.name,
                    kind: v.kind,
                    color: v.color,
                    accentColor: v.accentColor,
                    maxSpeedKmh: Math.round(v.maxSpeed * 3.6),
                  },
                  timer: 3.2,
                };
                showToast(
                  hadDriver ? `¡Vehículo robado! ${v.name}` : `Conduciendo ${v.name}`,
                  2.0
                );
              },
            });
            if (seqRes.done) {
              hijackSeqRef.current = null;
            }
          }

          const activeHijackId = hijackSeqRef.current?.vehicleId ?? null;
          for (let i = 0; i < vehicles.length; i++) {
            const v = vehicles[i];
            if (v.id !== activeHijackId && v.doorOpenAngle && v.doorOpenAngle > 0) {
              v.doorOpenAngle = Math.max(0, v.doorOpenAngle - simDt * 2.8);
            }
          }

          if (input.missionJustPressed) {
            const nearM = findNearestAvailableMission(player, missions);
            if (nearM) {
              startMissionWithRoute(nearM.id);
            }
          }

          let playerVeh = player.vehicleId
            ? vehicles.find((v) => v.id === player.vehicleId) ?? null
            : null;

          if (playerVeh && input.honkJustPressed) {
            audioRef.current.playHorn();
          }

          // Fixed-cap physics substeps prevent tunneling and high-speed oscillation on dt spikes
          const subSteps = Math.max(1, Math.min(3, Math.ceil(simDt / (1 / 60))));
          const subDt = simDt / subSteps;
          const keyThrottle = (input.up ? 1 : 0) - (input.down ? 1 : 0);
          const throttle = keyThrottle !== 0 ? keyThrottle : gp.throttle - gp.brake;
          const keySteer = (input.right ? 1 : 0) - (input.left ? 1 : 0);
          const usingAnalogSteer = keySteer === 0 && Math.abs(gp.moveX) > 0.01;
          const rawSteer = keySteer !== 0 ? keySteer : gp.moveX;

          // Progressive steering ramp for keyboard; direct responsive tracking for analog stick
          if (playerVeh) {
            const speedNorm = Math.min(1, Math.abs(playerVeh.speed) / Math.max(12, playerVeh.maxSpeed));
            const rampRate = usingAnalogSteer
              ? 18.0
              : rawSteer === 0
              ? 12.0
              : rawSteer * steerInputRef.current < 0
              ? 11.5
              : 7.2 * (1 - 0.34 * speedNorm);
            steerInputRef.current += (rawSteer - steerInputRef.current) * Math.min(1, simDt * rampRate);
            if (rawSteer === 0 && Math.abs(steerInputRef.current) < 0.015) {
              steerInputRef.current = 0;
            }
          } else {
            steerInputRef.current = 0;
          }

          const steer = steerInputRef.current;
          const activeCamYaw = normalizeAngle(chaseCamStateRef.current.yaw + userOrbitOffsetRef.current);

          for (let step = 0; step < subSteps; step++) {
            if (playerVeh) {
              stepVehiclePhysics(
                playerVeh,
                throttle,
                steer,
                Boolean(input.handbrake),
                wMods.gripMultiplier,
                subDt,
                CALDAS_URBAN_BOUNDS,
                (skLat: number, skLng: number) => {
                  particles3d.spawn(skLat, skLng, 0, 0, 1.6, 2.2, '#0f172a', 'skid');
                },
                (cLat: number, cLng: number, sev: number) => {
                  if (sev > 0.25) {
                    hitstopTimerRef.current = 0.032;
                    traumaRef.current = Math.min(0.85, traumaRef.current + 0.22 + sev * 0.38);
                  }
                  if (gp.connected && sev > 0.2) {
                    crashRumbleUntilMsRef.current = now + 260;
                    triggerGamepadRumble(gp.index, 160 + sev * 180, 0.35 * sev, 0.85 * sev);
                  }
                  particles3d.spawnBurst(cLat, cLng, 14, 7.5, '#fbbf24', 'spark', 3.2);
                  audioRef.current.playCrash(sev);
                }
              );
            } else if (!activeHijackId) {
              stepPlayerOnFoot(
                player,
                step === 0 ? input : { ...input, jumpJustPressed: false },
                subDt,
                CALDAS_URBAN_BOUNDS,
                activeCamYaw,
                {
                  onJump: () => audioRef.current.playJump(),
                  onLand: () => {
                    audioRef.current.playLand();
                    if (gp.connected) triggerGamepadRumble(gp.index, 65, 0.2, 0.12);
                  },
                }
              );
            }

            stepTrafficAI(
              vehicles,
              player,
              wMods.gripMultiplier,
              subDt,
              timeSec,
              {
                onNpcHonk: (_v, distToPlayerM) => {
                  audioRef.current.playNpcHonk(distToPlayerM);
                },
              },
              activeHijackId
            );
            stepPedestrians(peds, player, vehicles, subDt, timeSec);

            resolveCollisions(
              vehicles,
              player,
              peds,
              subDt,
              {
                onCrash: (cLat, cLng, sev, involvesPlayer) => {
                  // ONLY apply hitstop & camera trauma when the player is directly involved!
                  if (involvesPlayer) {
                    hitstopTimerRef.current = 0.036;
                    traumaRef.current = Math.min(0.85, traumaRef.current + 0.26 + sev * 0.38);
                    audioRef.current.playCrash(sev);
                    if (gp.connected && sev > 0.18) {
                      crashRumbleUntilMsRef.current = now + 260;
                      triggerGamepadRumble(gp.index, 180 + sev * 190, 0.4 * sev, 0.9 * sev);
                    }
                  } else {
                    const d = haversineMeters(player, { lat: cLat, lng: cLng });
                    if (d < 45) {
                      audioRef.current.playCrash(sev * Math.max(0.15, 1 - d / 45));
                    }
                  }
                  particles3d.spawnBurst(cLat, cLng, involvesPlayer ? 16 : 8, 7.5, '#fbbf24', 'spark', 3.2);
                },
                onPedHit: (ped, involvesPlayer) => {
                  if (involvesPlayer) {
                    hitstopTimerRef.current = 0.028;
                    traumaRef.current = Math.min(0.7, traumaRef.current + 0.22);
                    audioRef.current.playCrash(0.35);
                  }
                  particles3d.spawnBurst(ped.lat, ped.lng, 10, 4.5, '#ef4444', 'blood', 2.8);
                },
              },
              activeHijackId
            );

            // Sync player coordinates AFTER collision resolution so camera & world never lag 1 frame
            if (playerVeh) {
              player.lat = playerVeh.lat;
              player.lng = playerVeh.lng;
              player.heading = playerVeh.heading;
              player.speed = Math.abs(playerVeh.speed);
            }
          }

          // Third-person weapon aiming, shooting, reload, world/vehicle bullet decals & NPC panic
          if (weaponCooldown > 0) weaponCooldown = Math.max(0, weaponCooldown - simDt);
          if (recoilTimer > 0) recoilTimer = Math.max(0, recoilTimer - simDt);
          if (muzzleFlashTimer > 0) muzzleFlashTimer = Math.max(0, muzzleFlashTimer - simDt);
          if (aimHoldTimer > 0) aimHoldTimer = Math.max(0, aimHoldTimer - simDt);
          if (hitMarkerTimer > 0) hitMarkerTimer = Math.max(0, hitMarkerTimer - simDt);
          crosshairSpread = Math.max(0, crosshairSpread - simDt * 3.4);

          if (reloadTimer > 0) {
            reloadTimer = Math.max(0, reloadTimer - simDt);
            if (reloadTimer <= 0) {
              player.pistolAmmo = player.pistolMagSize ?? PISTOL_MAG_SIZE;
            }
          }

          const hasPistol = !playerVeh && !activeHijackId && (player.equippedWeapon ?? 'unarmed') === 'pistol';
          const gpFireNow = hasPistol && !menuSuppressesGameplay && !weaponWheelRef.current.open && gp.connected && gp.throttle > 0.35;
          const gpFireEdge = gpFireNow && !prevGpTriggerFire;
          prevGpTriggerFire = gpFireNow;
          const fireTriggered =
            hasPistol &&
            !menuSuppressesGameplay &&
            !weaponWheelRef.current.open &&
            (fireJustPressedRef.current || gpFireEdge);
          fireJustPressedRef.current = false;

          isAimingNow =
            hasPistol &&
            !menuSuppressesGameplay &&
            !weaponWheelRef.current.open &&
            (aimMouseHeldRef.current || (gp.connected && gp.brake > 0.25));

          if (hasPistol && (isAimingNow || aimHoldTimer > 0 || fireTriggered)) {
            const aimDiff = normalizeAngle(activeCamYaw - player.heading);
            const aimTurnRate = fireTriggered ? 1.0 : Math.min(1, simDt * 18);
            player.heading = normalizeAngle(player.heading + aimDiff * aimTurnRate);
          }

          if (fireTriggered && weaponCooldown <= 0 && reloadTimer <= 0) {
            const curAmmo = player.pistolAmmo ?? PISTOL_MAG_SIZE;
            if (curAmmo > 0) {
              player.pistolAmmo = curAmmo - 1;
              weaponCooldown = PISTOL_COOLDOWN_SEC;
              recoilTimer = 0.16;
              muzzleFlashTimer = 0.055;
              aimHoldTimer = 0.72;
              crosshairSpread = Math.min(1.0, crosshairSpread + 0.42);
              traumaRef.current = Math.min(0.85, traumaRef.current + 0.09);
              audioRef.current.playGunshot();
              if (gp.connected) {
                triggerGamepadRumble(gp.index, 85, 0.32, 0.55);
              }

              // Raycast straight through screen center (crosshair) starting just past player plane
              camera.getWorldDirection(_camFwd);
              const pxNow = lngToX(player.lng);
              const pzNow = latToZ(player.lat);
              const pgyNow = groundHeightAtXZ(pxNow, pzNow);
              const toPlayerProj =
                (pxNow - camera.position.x) * _camFwd.x +
                (pgyNow + 1.35 - camera.position.y) * _camFwd.y +
                (pzNow - camera.position.z) * _camFwd.z;
              const startDist = Math.max(0.15, toPlayerProj - 0.12);
              const rayOx = camera.position.x + _camFwd.x * startDist;
              const rayOy = camera.position.y + _camFwd.y * startDist;
              const rayOz = camera.position.z + _camFwd.z * startDist;

              const hit = castWeaponRay(
                rayOx,
                rayOy,
                rayOz,
                _camFwd.x,
                _camFwd.y,
                _camFwd.z,
                PISTOL_MAX_RANGE_M,
                vehicles,
                peds,
                player.vehicleId
              );

              // Tracer origin from right-hand pistol muzzle
              if (playerRig.muzzleFlashMesh && playerRig.root.parent === scene) {
                playerRig.root.updateMatrixWorld(true);
                playerRig.muzzleFlashMesh.getWorldPosition(_muzzleWorld);
              } else {
                _muzzleWorld.set(
                  pxNow + Math.cos(player.heading) * 0.55,
                  pgyNow + 1.48,
                  pzNow + Math.sin(player.heading) * 0.55
                );
              }
              bulletDecals3d.spawnTracer(
                _muzzleWorld.x,
                _muzzleWorld.y,
                _muzzleWorld.z,
                hit.x,
                hit.y,
                hit.z
              );

              const shotOutcome = applyWeaponShotImpact(hit, pxNow, pzNow, player, vehicles, peds);

              if (hit.kind === 'building') {
                bulletDecals3d.addWorldDecal(hit.x, hit.y, hit.z, hit.nx, hit.ny, hit.nz, 0.2);
                const hitLL = metersXZToLatLng(hit.x, hit.z);
                particles3d.spawnBurst(hitLL.lat, hitLL.lng, 8, 5.2, '#e2e8f0', 'smoke', 2.4);
                particles3d.spawnBurst(hitLL.lat, hitLL.lng, 4, 6.2, '#fde047', 'spark', 2.2);
                audioRef.current.playImpactSound('building');
              } else if (hit.kind === 'ground') {
                bulletDecals3d.addWorldDecal(hit.x, hit.y, hit.z, hit.nx, hit.ny, hit.nz, 0.22);
                const hitLL = metersXZToLatLng(hit.x, hit.z);
                particles3d.spawnBurst(hitLL.lat, hitLL.lng, 8, 4.6, '#d6d3d1', 'smoke', 2.4);
                audioRef.current.playImpactSound('ground');
              } else if (hit.kind === 'vehicle' && hit.targetId) {
                if (
                  hit.localX !== undefined &&
                  hit.localY !== undefined &&
                  hit.localZ !== undefined
                ) {
                  bulletDecals3d.addVehicleDecal(
                    hit.targetId,
                    hit.localX,
                    hit.localY,
                    hit.localZ,
                    hit.localNx ?? 0,
                    hit.localNy ?? 1,
                    hit.localNz ?? 0,
                    0.18
                  );
                }
                const hitLL = metersXZToLatLng(hit.x, hit.z);
                particles3d.spawnBurst(hitLL.lat, hitLL.lng, 12, 7.2, '#fbbf24', 'spark', 2.8);
                audioRef.current.playImpactSound('vehicle');
                hitMarkerTimer = 0.14;
                hitMarkerKill = false;
              } else if (hit.kind === 'ped') {
                const hitLL = metersXZToLatLng(hit.x, hit.z);
                particles3d.spawnBurst(hitLL.lat, hitLL.lng, 11, 4.8, '#ef4444', 'blood', 2.6);
                audioRef.current.playImpactSound('ped');
                hitMarkerTimer = 0.18;
                hitMarkerKill = shotOutcome.pedKilled;
              }

              if (player.pistolAmmo <= 0) {
                reloadTimer = PISTOL_RELOAD_SEC;
                audioRef.current.playReloadSound();
              }
            }
          }

          weaponVisualStateRef.current.isAiming = isAimingNow || aimHoldTimer > 0;
          weaponVisualStateRef.current.aimPitch = cameraPitchRef.current - 0.18;
          weaponVisualStateRef.current.recoil01 = recoilTimer / 0.16;
          weaponVisualStateRef.current.muzzleFlashActive = muzzleFlashTimer > 0;

          if (playerVeh) {
            driveDistTraveledRef.current += Math.abs(playerVeh.speed) * simDt;
            const curX = lngToX(playerVeh.lng);
            const curZ = latToZ(playerVeh.lat);
            const curSurface = getSurfaceAtXZ(curX, curZ);
            const surfRumble = computeVehicleSurfaceRumble({
              surface: curSurface,
              prevSurface: prevDriveSurfaceRef.current,
              speedMs: playerVeh.speed,
              maxSpeedMs: playerVeh.maxSpeed,
              lateralSpeedMs: playerVeh.lateralSpeed,
              handbrake: Boolean(input.handbrake),
              vehicleKind: playerVeh.kind,
              distTraveledM: driveDistTraveledRef.current,
              suspVel: playerVeh.suspVel ?? 0,
            });
            prevDriveSurfaceRef.current = curSurface;

            if (gp.connected && now >= crashRumbleUntilMsRef.current) {
              if (surfRumble.curbBump) {
                lastSurfaceRumbleMsRef.current = now;
                triggerGamepadRumble(
                  gp.index,
                  surfRumble.durationMs,
                  surfRumble.weakMagnitude,
                  surfRumble.strongMagnitude
                );
              } else if (
                (surfRumble.weakMagnitude > 0.015 || surfRumble.strongMagnitude > 0.015) &&
                now - lastSurfaceRumbleMsRef.current >= 75
              ) {
                lastSurfaceRumbleMsRef.current = now;
                triggerGamepadRumble(
                  gp.index,
                  surfRumble.durationMs,
                  surfRumble.weakMagnitude,
                  surfRumble.strongMagnitude
                );
              }
            }
          } else {
            prevDriveSurfaceRef.current = null;
            driveDistTraveledRef.current = 0;
          }

          if (playerVeh && playerVeh.hp <= 0) {
            particles3d.spawnBurst(playerVeh.lat, playerVeh.lng, 22, 10, '#f97316', 'spark', 4);
            exitVehicle(player, vehicles);
            playerVeh = null;
            vehicleBannerRef.current = null;
            player.hp = Math.max(0, player.hp - 22);
            audioRef.current.playCrash(1.0);
            traumaRef.current = 0.85;
          }

          const prevWantedLevel = player.wantedLevel;
          const prevDispatchLeft = player.wantedDispatchLeft ?? 0;

          stepWantedDecay(player, simDt);

          const pursuitRes = stepPolicePursuitAndEscape(player, vehicles, peds, simDt);
          if (prevWantedLevel === 0 && player.wantedLevel >= 1 && (player.wantedDispatchLeft ?? 0) > 0) {
            showToast('¡Alerta policial! Patrullas en camino al área', 2.6);
          } else if (prevDispatchLeft > 0 && (player.wantedDispatchLeft ?? 0) <= 0 && player.wantedLevel >= 1) {
            showToast('¡Patrullas desplegadas! Persecución iniciada', 2.6);
          } else if (pursuitRes.enteredPassive) {
            showToast('Policía en búsqueda pasiva · Evita que te vea una patrulla', 3.0);
          } else if (pursuitRes.spottedAgain) {
            showToast('¡Una patrulla te vio en el área! Persecución activa', 2.8);
          } else if (pursuitRes.escaped) {
            audioRef.current.playMissionChime(true);
            showToast('Alerta policial desactivada · +$100', 3.4);
          }

          if (
            player.wantedLevel >= 1 &&
            player.wantedState === 'active' &&
            (player.wantedDispatchLeft ?? 0) <= 0
          ) {
            const desiredPolice = Math.min(6, Math.max(1, player.wantedLevel));
            let policeCount = 0;
            let healthyNearCount = 0;
            let farOrWrecked: Vehicle | null = null;
            for (let i = 0; i < vehicles.length; i++) {
              const v = vehicles[i];
              if (v.kind !== 'police' || v.occupiedBy === 'player') continue;
              policeCount++;
              const dist = haversineMeters(v, player);
              if (v.hp > 0 && dist < 250) {
                healthyNearCount++;
              } else if (!farOrWrecked && (v.hp <= 0 || dist >= 250)) {
                farOrWrecked = v;
              }
            }

            if (healthyNearCount < desiredPolice && (farOrWrecked || policeCount < 8)) {
              const spawnPick = findOutOfViewPoliceSpawn({
                playerX: lngToX(player.lng),
                playerZ: latToZ(player.lat),
                playerHeading: player.heading,
                camX: camera.position.x,
                camZ: camera.position.z,
                camLookX: _lookTarget.x,
                camLookZ: _lookTarget.z,
                fovDeg: camera.fov,
                aspect: camera.aspect,
                existingVehicles: vehicles,
                minDistM: 92,
                maxDistM: 195,
              });

              const spawnNode =
                spawnPick?.node ??
                findNearestRoadNode(
                  metersXZToLatLng(
                    lngToX(player.lng) - Math.cos(player.heading) * 145,
                    latToZ(player.lat) - Math.sin(player.heading) * 145
                  )
                );
              const targetN = spawnPick?.targetNodeId ?? spawnNode.neighbors[0] ?? spawnNode.id;
              const initHeading =
                spawnPick?.initHeading ??
                Math.atan2(
                  latToZ(player.lat) - latToZ(spawnNode.lat),
                  lngToX(player.lng) - lngToX(spawnNode.lng)
                );

              if (farOrWrecked) {
                farOrWrecked.lat = spawnNode.lat;
                farOrWrecked.lng = spawnNode.lng;
                farOrWrecked.heading = initHeading;
                farOrWrecked.hp = farOrWrecked.maxHp;
                farOrWrecked.frontDamage = 0;
                farOrWrecked.rearDamage = 0;
                farOrWrecked.sideDamage = 0;
                farOrWrecked.occupiedBy = 'npc';
                farOrWrecked.sirenOn = true;
                farOrWrecked.speed = 22;
                farOrWrecked.lateralSpeed = 0;
                farOrWrecked.steerAngle = 0;
                farOrWrecked.aiTargetNodeId = targetN;
                farOrWrecked.aiPrevNodeId = spawnNode.id;
                farOrWrecked.aiPursuitRouteIds = undefined;
                farOrWrecked.aiPursuitRole = undefined;
                farOrWrecked.aiPursuitRouteTimer = 0;
                farOrWrecked.aiStuckTimer = 0;
                farOrWrecked.aiReverseTimer = 0;
                farOrWrecked.aiPoliceBoostTimer = 6.5;
              } else if (policeCount < 8) {
                const spec = VEHICLE_SPECS.police;
                vehicles.push({
                  id: `veh-cop-reinf-${nextPoliceSpawnIdRef.current++}`,
                  kind: 'police',
                  name: spec.name,
                  lat: spawnNode.lat,
                  lng: spawnNode.lng,
                  heading: initHeading,
                  speed: 22,
                  lateralSpeed: 0,
                  steerAngle: 0,
                  pitchImpulse: 0,
                  maxSpeed: spec.maxSpeed,
                  accel: spec.accel,
                  turnRate: spec.turnRate,
                  lengthM: spec.lengthM,
                  widthM: spec.widthM,
                  mass: spec.mass,
                  hp: spec.hp,
                  maxHp: spec.hp,
                  frontDamage: 0,
                  rearDamage: 0,
                  sideDamage: 0,
                  smokeTimer: 0,
                  color: spec.colors[0],
                  accentColor: spec.accentColor,
                  occupiedBy: 'npc',
                  sirenOn: true,
                  hitFlash: 0,
                  aiTargetNodeId: targetN,
                  aiPrevNodeId: spawnNode.id,
                  aiWaitTimer: 0,
                  aiPursuitRouteTimer: 0,
                  aiStuckTimer: 0,
                  aiReverseTimer: 0,
                  aiPoliceBoostTimer: 6.5,
                });
              }
            }
          }

          const mOutcome = stepActiveMission(missions, player, simDt);
          if (mOutcome.completedMission) {
            completedCountRef.current += 1;
            setMissionsUi([...missions]);
            audioRef.current.playMissionChime(true);
            showToast(`¡Misión completada! +$${mOutcome.completedMission.rewardCash}`, 3.2);
          } else if (mOutcome.failedMission) {
            setMissionsUi([...missions]);
            showToast('Tiempo agotado en la misión', 2.5);
          }

          const cwp = customWaypointRef.current;
          if (cwp) {
            if (cwp.routePath.length >= 2) {
              cwp.routePath = consumeRouteProgress(cwp.routePath, player);
            }
            if (haversineMeters(player, cwp) <= 18) {
              customWaypointRef.current = null;
              minimapLiveRef.current.customWaypoint = null;
              setCustomWaypointUi(null);
              audioRef.current.playMissionChime(true);
              showToast(`¡Llegaste a ${cwp.label}!`, 3.0);
            }
          }

          const currentSector = getSectorName(player.lat, player.lng);
          if (currentSector !== lastSectorRef.current) {
            lastSectorRef.current = currentSector;
            const sxz = latLngToMetersXZ(player.lat, player.lng);
            zoneBannerRef.current = {
              info: {
                title: currentSector,
                altitudeM: Math.round(elevationMetersAtXZ(sxz.x, sxz.z)),
              },
              timer: 3.0,
            };
          }

          if (player.hp <= 0 || player.bustedProgress >= 1) {
            endReasonRef.current = player.bustedProgress >= 1 ? 'busted' : 'wasted';
            phaseRef.current = 'gameover';
            document.exitPointerLock?.();
            syncBodyState('gameover');
            audioRef.current.silenceLoops();
            keysHeldRef.current = {};
            lookBehindRef.current = false;
            steerInputRef.current = 0;
          }

          particles3d.stepAndSync(simDt);
          bulletDecals3d.stepAndSync(simDt, vehicles);

          // Dynamic GTA-style NPC & traffic bubble streaming centered around player position & density settings
          const streamTracker = lastStreamRef.current;
          streamTracker.timer += simDt;
          const pNowX = lngToX(player.lng);
          const pNowZ = latToZ(player.lat);
          const movedFar =
            Math.hypot(pNowX - streamTracker.x, pNowZ - streamTracker.z) > 22;
          const densityKey = `${budgets.npcVehicleTarget}|${budgets.pedTarget}|${budgets.vehicleDespawnDistM}`;
          if (
            streamTracker.timer >= 0.65 ||
            movedFar ||
            streamTracker.densityKey !== densityKey
          ) {
            streamTracker.timer = 0;
            streamTracker.x = pNowX;
            streamTracker.z = pNowZ;
            streamTracker.densityKey = densityKey;
            syncWorldPopulationBubble(
              player,
              vehicles,
              peds,
              {
                targetNpcVehicles: budgets.npcVehicleTarget,
                targetPeds: budgets.pedTarget,
                vehicleDespawnDistM: budgets.vehicleDespawnDistM,
                vehicleSpawnMinM: budgets.vehicleSpawnMinM,
                vehicleSpawnMaxM: budgets.vehicleSpawnMaxM,
                pedDespawnDistM: budgets.pedDespawnDistM,
                pedSpawnMinM: budgets.pedSpawnMinM,
                pedSpawnMaxM: budgets.pedSpawnMaxM,
              },
              streamIdCounterRef.current
            );
          }

          const anySiren =
            (player.wantedLevel > 0 &&
              player.wantedState === 'active' &&
              (player.wantedDispatchLeft ?? 0) <= 0) ||
            Boolean(playerVeh?.sirenOn);
          const skidIntensity = playerVeh
            ? Math.min(
                1,
                Math.max(
                  playerVeh.handbraking && Math.abs(playerVeh.speed) > 4 ? 0.85 : 0,
                  Math.max(0, Math.abs(playerVeh.lateralSpeed) - 2.6) / 6.5
                )
              )
            : 0;
          audioRef.current.updateDrivingLoops(
            Boolean(playerVeh),
            playerVeh ? playerVeh.speed : 0,
            anySiren,
            simDt,
            playerVeh?.rpmNorm ?? 0.2,
            skidIntensity
          );
        }

        const activeVeh = player.vehicleId
          ? vehicles.find((v) => v.id === player.vehicleId) ?? null
          : null;
        const focusLat = activeVeh ? activeVeh.lat : player.lat;
        const focusLng = activeVeh ? activeVeh.lng : player.lng;
        const pxz = latLngToMetersXZ(focusLat, focusLng);
        const pgy = groundHeightAtXZ(pxz.x, pxz.z);
        _targetWorld.set(pxz.x, pgy + (activeVeh ? 0 : (player.verticalY ?? 0) * 0.45), pxz.z);

        const terrainSlopePitch = activeVeh
          ? getTerrainSlopeXZ(pxz.x, pxz.z, activeVeh.heading).pitch
          : 0;

        const camOut = stepChaseCamera(chaseCamStateRef.current, {
          targetX: _targetWorld.x,
          targetY: _targetWorld.y,
          targetZ: _targetWorld.z,
          heading: activeVeh ? activeVeh.heading : player.heading,
          speed: activeVeh ? Math.abs(activeVeh.speed) : player.speed,
          signedSpeed: activeVeh ? activeVeh.speed : player.speed,
          lateralSpeed: activeVeh ? activeVeh.lateralSpeed : 0,
          inVehicle: Boolean(activeVeh),
          isMoto: activeVeh?.kind === 'moto',
          preset: cameraPresetRef.current,
          userOrbitOffset: userOrbitOffsetRef.current,
          cameraPitch: cameraPitchRef.current,
          zoomOffset: cameraZoomOffsetRef.current,
          lookBehind: lookBehindRef.current || gp.buttons.r3,
          orbitIdleTime: orbitIdleTimeRef.current,
          slopePitch: terrainSlopePitch,
          draggingLook: draggingLookRef.current.active || gpUsingLook,
          trauma: traumaRef.current,
          timeSec,
          dt,
          groundHeightFn: groundHeightAtXZ,
          isAiming: isAimingNow,
        });

        userOrbitOffsetRef.current = camOut.nextUserOrbitOffset;
        camera.position.set(camOut.camX, camOut.camY, camOut.camZ);
        _lookTarget.set(camOut.lookX, camOut.lookY, camOut.lookZ);
        camera.lookAt(_lookTarget);
        if (camOut.rollRad !== 0) {
          camera.rotateZ(camOut.rollRad);
        }

        if (Math.abs(camera.fov - camOut.fov) > 0.03) {
          camera.fov = camOut.fov;
          camera.updateProjectionMatrix();
        }
      }

      const { nightAmount, rainAmount } = weatherRig.update(weather, camera.position, _targetWorld, dt);
      syncEntitiesToScene(dt, timeSec, nightAmount, wMods.headlightsOn, false, dynamicLodScale);

      const nearbyVehicle =
        phase === 'playing' && !player.vehicleId && !hijackSeqRef.current
          ? findNearestStealableVehicle(player.lat, player.lng, vehicles)
          : null;
      const nearbyMission =
        phase === 'playing' ? findNearestAvailableMission(player, missions) : null;
      const activeM = missions.find((m) => m.status === 'active') ?? null;

      let nearbyRingXZ: { x: number; z: number } | null = null;
      if (nearbyVehicle) {
        _nearbyRingScratch.x = lngToX(nearbyVehicle.lng);
        _nearbyRingScratch.z = latToZ(nearbyVehicle.lat);
        nearbyRingXZ = _nearbyRingScratch;
      } else if (nearbyMission) {
        _nearbyRingScratch.x = lngToX(nearbyMission.pickupLng);
        _nearbyRingScratch.z = latToZ(nearbyMission.pickupLat);
        nearbyRingXZ = _nearbyRingScratch;
      }

      const cwpActive = customWaypointRef.current;
      const activeRoute: LatLng[] = activeM
        ? activeM.routePath
        : cwpActive
        ? cwpActive.routePath
        : [];
      const beaconTarget: LatLng | null = activeM
        ? activeM.stage === 'to_pickup'
          ? { lat: activeM.pickupLat, lng: activeM.pickupLng }
          : { lat: activeM.targetLat, lng: activeM.targetLng }
        : cwpActive
        ? { lat: cwpActive.lat, lng: cwpActive.lng }
        : null;
      const beaconColor = activeM ? '#10b981' : '#38bdf8';

      _pxzScratch.x = lngToX(player.lng);
      _pxzScratch.z = latToZ(player.lat);
      worldProps.updateDynamicMarkers(
        timeSec,
        activeRoute,
        beaconTarget,
        beaconColor,
        nearbyRingXZ,
        nightAmount,
        _pxzScratch,
        rainAmount,
        budgets.maxStreetLights
      );

      const shadowsActiveNow = !isSoftwareGl && budgets.shadowMapSize > 0;
      if (shadowsActiveNow) {
        shadowFrameCounter++;
        const shadowInterval = budgets.shadowMapSize <= 512 || dynamicLodScale < 0.88 ? 3 : 2;
        if (shadowFrameCounter % shadowInterval === 0) {
          renderer.shadowMap.needsUpdate = true;
        }
      }
      const chunkStats = worldProps.updateWorldStreaming(
        camera,
        budgets,
        shadowsActiveNow,
        dynamicLodScale
      );

      renderer.render(scene, camera);

      const currentTelemetry: PerformanceTelemetry = {
        fps: fpsEma,
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        visibleChunks: chunkStats.visibleChunks,
        totalChunks: chunkStats.totalChunks,
        activeVehicles: vehicles.length,
        activePeds: peds.length,
        renderWidth: Math.round(vpW * renderer.getPixelRatio()),
        renderHeight: Math.round(vpH * renderer.getPixelRatio()),
      };
      perfTelemetryRef.current = currentTelemetry;
      telemetrySyncAcc += dt;
      if (telemetrySyncAcc >= 0.4 && (settingsModalOpenRef.current || gSettings.showFpsCounter)) {
        telemetrySyncAcc = 0;
        setPerfTelemetry(currentTelemetry);
      }

      const showBubbles = phase === 'playing' && !mapModalOpenRef.current && !settingsModalOpenRef.current;
      if (showBubbles) {
        camera.getWorldDirection(_camFwd);
        _talkingCandidates.length = 0;

        for (let i = 0; i < peds.length; i++) {
          const ped = peds[i];
          if (!ped.dialogueText || ped.state === 'ko') continue;
          const pedX = lngToX(ped.lng);
          const pedZ = latToZ(ped.lat);
          const dx = pedX - _pxzScratch.x;
          if (dx > 28 || dx < -28) continue;
          const dz = pedZ - _pxzScratch.z;
          if (dz > 28 || dz < -28) continue;
          const distSq = dx * dx + dz * dz;
          if (distSq > 28 * 28) continue;
          const pgy = groundHeightAtXZ(pedX, pedZ);
          _projVec.set(pedX, pgy + 2.38, pedZ);
          _pedDir.subVectors(_projVec, camera.position);
          if (_pedDir.dot(_camFwd) <= 0.5) continue;
          _projVec.project(camera);
          if (_projVec.z > 1) continue;
          const sx = (_projVec.x * 0.5 + 0.5) * vpW;
          const sy = (-_projVec.y * 0.5 + 0.5) * vpH;
          if (sx < 40 || sx > vpW - 40 || sy < 30 || sy > vpH - 40) continue;
          _talkingCandidates.push({ ped, x: sx, y: sy, dist: Math.sqrt(distSq) });
        }

        if (_talkingCandidates.length > 1) {
          _talkingCandidates.sort((a, b) => a.dist - b.dist);
        }
        for (let b = 0; b < 4; b++) {
          const el = speechBubbleRefs.current[b];
          const textEl = speechTextRefs.current[b];
          const roleEl = speechRoleRefs.current[b];
          if (!el || !textEl || !roleEl) continue;
          const item = _talkingCandidates[b];
          if (!item) {
            if (el.style.display !== 'none') el.style.display = 'none';
          } else {
            if (el.style.display !== 'block') el.style.display = 'block';
            el.style.transform = `translate3d(${Math.round(item.x)}px, ${Math.round(item.y)}px, 0) translate(-50%, -100%)`;
            el.style.opacity = item.dist > 20 ? String(Math.max(0.25, 1 - (item.dist - 20) / 8)) : '1';
            if (textEl.textContent !== item.ped.dialogueText) {
              textEl.textContent = item.ped.dialogueText;
            }
            const roleLabel =
              item.ped.role === 'police'
                ? 'Policía'
                : item.ped.role === 'vendor'
                ? 'Vendedor'
                : 'Caldeño';
            if (roleEl.textContent !== roleLabel) {
              roleEl.textContent = roleLabel;
            }
          }
        }
      } else {
        for (let b = 0; b < 4; b++) {
          const el = speechBubbleRefs.current[b];
          if (el && el.style.display !== 'none') el.style.display = 'none';
        }
      }

      // Keep GtaMinimap live ref pointed at current mutable state (zero React renders)
      minimapLiveRef.current.player = player;
      minimapLiveRef.current.vehicles = vehicles;
      minimapLiveRef.current.missions = missions;
      minimapLiveRef.current.customWaypoint = customWaypointRef.current;
      minimapLiveRef.current.cameraYaw = chaseCamStateRef.current.yaw;
      minimapLiveRef.current.timeSec = timeSec;

      hudSyncAcc += dt;
      if (hudSyncAcc >= 0.13) {
        hudSyncAcc = 0;
        const playerVeh = player.vehicleId
          ? vehicles.find((v) => v.id === player.vehicleId) ?? null
          : null;
        const activeDest = activeM
          ? activeM.stage === 'to_pickup'
            ? { lat: activeM.pickupLat, lng: activeM.pickupLng }
            : { lat: activeM.targetLat, lng: activeM.targetLng }
          : null;
        const curAlt = Math.round(elevationMetersAtXZ(_pxzScratch.x, _pxzScratch.z));
        const wp = customWaypointRef.current;

        let availCount = 0;
        for (let i = 0; i < missions.length; i++) {
          if (missions[i].status === 'available') availCount++;
        }

        const nextHud: HudSnapshot = {
          phase: phaseRef.current,
          hp: Math.round(player.hp),
          maxHp: player.maxHp,
          stamina: Math.round(player.stamina),
          cash: Math.round(player.cash),
          wantedLevel: player.wantedLevel,
          wantedState: player.wantedState,
          wantedDispatching: player.wantedLevel > 0 && (player.wantedDispatchLeft ?? 0) > 0,
          wantedEscaping: player.wantedEscaping,
          wantedEvadeProgress: player.wantedEvadeProgress,
          wantedCooldownLeft: player.wantedCooldownLeft,
          bustedProgress: player.bustedProgress,
          speedKmh: playerVeh ? Math.round(Math.abs(playerVeh.speed) * 3.6) : 0,
          inVehicle: Boolean(playerVeh),
          vehicleName: playerVeh ? playerVeh.name : '',
          vehicleHp: playerVeh ? Math.round(playerVeh.hp) : 0,
          vehicleMaxHp: playerVeh ? playerVeh.maxHp : 0,
          vehicleGear: playerVeh ? (playerVeh.gear ?? 1) : 1,
          vehicleRpmNorm: playerVeh ? (playerVeh.rpmNorm ?? 0.2) : 0,
          vehicleBraking: playerVeh ? Boolean(playerVeh.braking) : false,
          vehicleHandbraking: playerVeh ? Boolean(playerVeh.handbraking) : false,
          vehicleDrifting: playerVeh
            ? Math.abs(playerVeh.speed) > 6 &&
              (Boolean(playerVeh.handbraking) || Math.abs(playerVeh.lateralSpeed) > 2.8)
            : false,
          gamepadConnected: gamepadStatusRef.current.connected,
          gamepadProfile: gamepadStatusRef.current.profile,
          gamepadLabel: gamepadStatusRef.current.label,
          nearbyVehicleName: nearbyVehicle ? nearbyVehicle.name : null,
          nearbyMissionTitle: nearbyMission ? nearbyMission.title : null,
          activeMission:
            activeM && activeDest
              ? {
                  title: activeM.title,
                  objectiveText:
                    activeM.stage === 'to_pickup'
                      ? `Recoger en ${activeM.pickupName}`
                      : `Ir a ${activeM.targetName}`,
                  timeLeftSec: activeM.timeLeftSec,
                  distanceM: haversineMeters(player, activeDest),
                  rewardCash: activeM.rewardCash,
                }
              : null,
          customWaypoint: wp
            ? {
                label: wp.label,
                distanceM: haversineMeters(player, wp),
              }
            : null,
          availableMissionsCount: availCount,
          completedMissionsCount: completedCountRef.current,
          stolenVehiclesCount: stolenCountRef.current,
          weather: weather.next,
          weatherLabel: WEATHER_LABELS[weather.next],
          sectorName: getSectorName(player.lat, player.lng),
          roadName: getRoadNameAtXZ(_pxzScratch.x, _pxzScratch.z),
          altitudeM: curAlt,
          mapType: 'hybrid',
          cameraMode: cameraPresetRef.current,
          muted: audioRef.current.isMuted(),
          placesLoadedCount: placesRef.current.length,
          elapsedSec: elapsedSecRef.current,
          endReason: endReasonRef.current,
          toastText: toastRef.current ? toastRef.current.text : null,
          vehicleBanner: vehicleBannerRef.current ? vehicleBannerRef.current.info : null,
          zoneBanner: zoneBannerRef.current ? zoneBannerRef.current.info : null,
          equippedWeapon: player.equippedWeapon ?? 'unarmed',
          pistolAmmo: player.pistolAmmo ?? PISTOL_MAG_SIZE,
          pistolMagSize: player.pistolMagSize ?? PISTOL_MAG_SIZE,
          isReloading: reloadTimer > 0,
          isAiming: isAimingNow,
          crosshairSpread: crosshairSpread + (player.speed > 1.2 ? 0.25 : 0),
          hitMarkerActive: hitMarkerTimer > 0,
          hitMarkerKill,
        };

        if (!hudSnapshotsEqual(lastCommittedHud, nextHud)) {
          lastCommittedHud = nextHud;
          setHud(nextHud);
        }
      }

      if (isSoftwareGl) {
        afterDraw(tick);
      } else {
        frameId = requestAnimationFrame(tick);
      }
    };

    frameId = requestAnimationFrame(tick);

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      canvasEl.removeEventListener('webglcontextlost', onContextLost);
      canvasEl.removeEventListener('mousedown', onMouseDown);
      canvasEl.removeEventListener('pointerdown', onPointerDown);
      canvasEl.removeEventListener('wheel', onWheel);
      canvasEl.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('resize', onResize);

      for (const rig of vehicleRigs.values()) {
        if (playerRig.root.parent === rig.driverSeatAnchor) {
          scene.add(playerRig.root);
        }
        disposeActiveVehicleRig(rig);
      }
      vehicleRigs.clear();
      vehicleRigPool.dispose();

      for (const rig of pedRigs.values()) {
        disposeActiveCharacterRig(rig);
      }
      pedRigs.clear();
      pedRigPool.dispose();

      scene.remove(
        playerRig.root,
        ejectedNpcRig.root,
        ejectedPoliceRig.root,
        headlightLeft,
        headlightRight,
        headlightTargetL,
        headlightTargetR,
        taillightGlow,
        sirenLightRed,
        sirenLightBlue
      );
      particles3d.dispose();
      bulletDecals3d.dispose();
      weatherRig.dispose();
      worldProps.dispose();
      envRT.dispose();
      renderer.dispose();
      if (canvasEl.parentNode === mount) {
        mount.removeChild(canvasEl);
      }
      worldPropsRef.current = null;
      particles3dRef.current = null;
      bulletDecals3dRef.current = null;
    };
  }, [showToast, startMissionWithRoute, syncBodyState]);

  const handleTriggerInteract = useCallback(() => {
    justPressedRef.current.interact = true;
  }, []);

  const handleTriggerMissionKey = useCallback(() => {
    justPressedRef.current.mission = true;
  }, []);

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-[#0b0f14]">
      {/* Dedicated Three.js 3D WebGL Viewport */}
      <div ref={mountRef} className="absolute inset-0 w-full h-full cursor-grab active:cursor-grabbing" />

      {/* Pooled Breath-of-the-Wild style NPC Floating Speech Bubbles */}
      <div className="fixed inset-0 z-10 pointer-events-none overflow-hidden">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            ref={(el) => {
              speechBubbleRefs.current[idx] = el;
            }}
            style={{
              display: 'none',
              position: 'absolute',
              left: 0,
              top: 0,
              willChange: 'transform',
            }}
          >
            <div
              className="relative max-w-[195px] rounded-xl border border-amber-300/45 px-2.5 py-1.5 shadow-xl"
              style={{ backgroundColor: 'rgba(13, 18, 25, 0.92)' }}
            >
              <span
                ref={(el) => {
                  speechRoleRefs.current[idx] = el;
                }}
                className="block text-[9px] font-bold uppercase tracking-wider text-amber-400 leading-none mb-0.5"
              />
              <span
                ref={(el) => {
                  speechTextRefs.current[idx] = el;
                }}
                className="block text-[11px] font-medium text-[#f4f1ea] leading-snug"
              />
              <div
                className="w-2.5 h-2.5 rotate-45 border-r border-b border-amber-300/45 absolute left-1/2 -translate-x-1/2 -bottom-1.5"
                style={{ backgroundColor: 'rgba(13, 18, 25, 0.92)' }}
              />
            </div>
          </div>
        ))}
      </div>

      {hud.phase === 'title' && (
        <TitleOverlay
          onStart={() => startGame(true)}
          onOpenMap={handleOpenMap}
          onOpenSettings={handleOpenSettings}
          gamepadConnected={hud.gamepadConnected}
          gamepadProfile={hud.gamepadProfile}
          gamepadLabel={hud.gamepadLabel}
        />
      )}

      <GameHud
        hud={hud}
        missions={missionsUi}
        missionBoardOpen={missionBoardOpen}
        minimapLiveRef={minimapLiveRef}
        showFpsCounter={graphicsSettings.showFpsCounter}
        fpsReadout={perfTelemetry.fps}
        onStartMission={startMissionWithRoute}
        onOpenMap={handleOpenMap}
        onClearWaypoint={handleClearWaypoint}
        onTriggerInteract={handleTriggerInteract}
        onTriggerMissionKey={handleTriggerMissionKey}
      />

      <WeaponWheel
        open={weaponWheelUi.open}
        selectedWeapon={weaponWheelUi.selected}
        pointerDx={weaponWheelUi.dx}
        pointerDy={weaponWheelUi.dy}
        pistolAmmo={weaponWheelUi.ammo}
        pistolMagSize={weaponWheelUi.magSize}
        gamepadConnected={hud.gamepadConnected}
        gamepadProfile={hud.gamepadProfile}
      />

      <MapPickerModal
        open={mapModalOpen}
        playerPos={{ lat: playerRef.current.lat, lng: playerRef.current.lng }}
        playerHeading={playerRef.current.heading}
        vehicles={vehiclesRef.current}
        missions={missionsUi}
        places={placesUi}
        activeWaypoint={customWaypointUi}
        wantedLevel={playerRef.current.wantedLevel}
        wantedState={playerRef.current.wantedState}
        crimeArea={
          playerRef.current.wantedLevel > 0 &&
          playerRef.current.crimeLat !== null &&
          playerRef.current.crimeLng !== null &&
          playerRef.current.crimeRadiusM > 0
            ? {
                lat: playerRef.current.crimeLat,
                lng: playerRef.current.crimeLng,
                radiusM: playerRef.current.crimeRadiusM,
              }
            : null
        }
        gamepadConnected={hud.gamepadConnected}
        gamepadProfile={hud.gamepadProfile}
        onClose={() => setMapModalOpen(false)}
        onSelectDestination={handleSelectCustomDestination}
        onClearDestination={handleClearWaypoint}
        onLaunchMission={(missionId) => {
          if (phaseRef.current === 'title') {
            startGame(true);
          }
          startMissionWithRoute(missionId);
        }}
      />

      <StatusModal
        hud={hud}
        isFullscreen={isFullscreen}
        onResume={togglePause}
        onOpenMap={handleOpenMap}
        onOpenSettings={handleOpenSettings}
        onToggleFullscreen={handleToggleFullscreen}
        onRestart={() => resetWorld('playing')}
        onReturnTitle={() => resetWorld('title')}
      />

      <GraphicsSettingsModal
        open={settingsModalOpen}
        settings={graphicsSettings}
        isFullscreen={isFullscreen}
        telemetry={perfTelemetry}
        gamepadConnected={hud.gamepadConnected}
        gamepadProfile={hud.gamepadProfile}
        onChange={handleChangeGraphicsSettings}
        onToggleFullscreen={handleToggleFullscreen}
        onResetDefault={handleResetGraphicsSettings}
        onClose={() => setSettingsModalOpen(false)}
      />
    </div>
  );
};
