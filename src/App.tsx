import { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { FullMapModal } from './components/FullMapModal';
import { WorldHud, type WorldHudStats } from './components/WorldHud';
import { DHAKA_ZONES } from './data/dhakaZones';
import {
  findSafeSpawnPointXZ,
  loadDhakaZone,
} from './services/overpassClient';
import {
  applyImpactToTrafficCar,
  attachGlbModelsToTraffic,
  createAmbientTraffic,
  disposeAmbientTraffic,
  getTrafficCarLabel,
  removeCarFromTraffic,
  stepAmbientTraffic,
  type AmbientCar,
  type AmbientTrafficRig,
} from './three/ambientTraffic';
import {
  disposeVehicleGlbTemplates,
  loadVehicleGlbTemplates,
  type VehicleGlbTemplates,
} from './three/vehicleGlbLoader';
import {
  buildModernResidentialBuildings,
  disposeModernResidentialBuildings,
  selectModernBuildingIds,
  type ModernBuildingsRig,
} from './three/modernBuildings';
import {
  applyThemeToCityDetails,
  buildCityDetails,
  disposeCityDetails,
  type CityDetailsRig,
} from './three/cityDetails';
import {
  adoptTrafficCarIntoFleet,
  attachGlbToFleetVehicle,
  createDrivableFleet,
  disposeDrivableFleet,
  syncDrivableFleet,
  type DrivableFleetRig,
  type ParkedFleetVehicle,
} from './three/drivableFleet';
import { renderGtaMinimap, renderRadarBase } from './three/minimap2d';
import {
  createParticleRig,
  disposeParticleRig,
  spawnParticleBurst,
  stepParticles,
  type ParticleRig,
} from './three/particles';
import {
  createPedestrians,
  disposePedestrians,
  hitPedestrian,
  stepPedestrians,
  type PedestriansRig,
} from './three/pedestrians';
import {
  checkObbOverlap,
  stepPlayerPhysics3D,
  type InputControls3D,
} from './three/physics3d';
import {
  applyThemeToPlayerRig,
  createPlayerAvatarRig,
  disposePlayerAvatarRig,
  syncPlayerAvatarRig,
  type PlayerAvatarRig,
} from './three/playerModels';
import { soundFx } from './three/soundFx';
import { CITY_THEMES } from './three/themes';
import type { TextureQuality } from './three/textures';
import {
  applyTextureQualityToCity3D,
  applyThemeToCity3D,
  buildCity3D,
  disposeCity3D,
  setCityShadowsEnabled,
  updateChunkVisibility,
  type BuiltCity3D,
} from './three/worldBuilder';
import type {
  CameraMode,
  MovementMode,
  ParkedVehicleState,
  Player3DState,
  ThemeId,
  ZoneWorldData,
} from './types/world';

// Pre-allocated math helpers outside animation loop (zero GC churn)
const _camDesired = new THREE.Vector3();
const _camLookAt = new THREE.Vector3();
const _skyTopColor = new THREE.Color();
const _skyHorizonColor = new THREE.Color();

const FIXED_ZONE = DHAKA_ZONES[0]; // Mirpur 10-11, Pallabi & Benaroshi Polli (1216)
const DRAW_DISTANCE = 460;
const CAR_ENTER_RADIUS = 7.4;

function detectSoftwareWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
}

function createSkyDome(): {
  mesh: THREE.Mesh;
  uniforms: { topColor: { value: THREE.Color }; bottomColor: { value: THREE.Color } };
  geo: THREE.SphereGeometry;
  mat: THREE.ShaderMaterial;
} {
  const uniforms = {
    topColor: { value: new THREE.Color(0x3182db) },
    bottomColor: { value: new THREE.Color(0xd2e9fc) },
  };
  const geo = new THREE.SphereGeometry(2200, 24, 16);
  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 bottomColor;
      varying vec3 vWorldPos;
      void main() {
        float h = clamp(normalize(vWorldPos).y * 1.38, 0.0, 1.0);
        vec3 col = mix(bottomColor, topColor, pow(h, 0.58));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const mesh = new THREE.Mesh(geo, mat);
  return { mesh, uniforms, geo, mat };
}

function updateSkyColors(
  uniforms: { topColor: { value: THREE.Color }; bottomColor: { value: THREE.Color } },
  themeId: ThemeId
) {
  if (themeId === 'day') {
    _skyTopColor.setHex(0x2f7fd9);
    _skyHorizonColor.setHex(0xd2e9fc);
  } else if (themeId === 'market') {
    _skyTopColor.setHex(0xc9693b);
    _skyHorizonColor.setHex(0xffd7a3);
  } else {
    _skyTopColor.setHex(0x040814);
    _skyHorizonColor.setHex(0x162749);
  }
  uniforms.topColor.value.copy(_skyTopColor);
  uniforms.bottomColor.value.copy(_skyHorizonColor);
}

type EnterableTarget =
  | { source: 'fleet'; vehicle: ParkedFleetVehicle; dist: number }
  | { source: 'traffic'; car: AmbientCar; label: string; dist: number };

function findNearestEnterableVehicle(
  fleet: DrivableFleetRig | null,
  traffic: AmbientTrafficRig | null,
  x: number,
  z: number,
  maxDist: number
): EnterableTarget | null {
  let best: EnterableTarget | null = null;
  let bestD = maxDist;
  if (fleet) {
    for (let i = 0; i < fleet.vehicles.length; i++) {
      const v = fleet.vehicles[i];
      const d = Math.hypot(v.x - x, v.z - z);
      if (d <= bestD) {
        bestD = d;
        best = { source: 'fleet', vehicle: v, dist: d };
      }
    }
  }
  if (traffic) {
    for (let i = 0; i < traffic.cars.length; i++) {
      const c = traffic.cars[i];
      const d = Math.hypot(c.visX - x, c.visZ - z);
      if (d <= bestD) {
        bestD = d;
        best = {
          source: 'traffic',
          car: c,
          label: getTrafficCarLabel(c.kind),
          dist: d,
        };
      }
    }
  }
  return best;
}

export default function App() {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const radarCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const radarBaseRef = useRef<HTMLCanvasElement | null>(null);

  // Mutable simulation refs so React UI updates never tear down WebGL
  const worldRef = useRef<ZoneWorldData | null>(null);
  const cityRef = useRef<BuiltCity3D | null>(null);
  const detailsRef = useRef<CityDetailsRig | null>(null);
  const trafficRef = useRef<AmbientTrafficRig | null>(null);
  const vehicleGlbsRef = useRef<VehicleGlbTemplates | null>(null);
  const modernBldgsRef = useRef<ModernBuildingsRig | null>(null);
  const pedsRef = useRef<PedestriansRig | null>(null);
  const fleetRef = useRef<DrivableFleetRig | null>(null);
  const particlesRef = useRef<ParticleRig | null>(null);
  const playerRigRef = useRef<PlayerAvatarRig | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const skyUniformsRef = useRef<{
    topColor: { value: THREE.Color };
    bottomColor: { value: THREE.Color };
  } | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const composerRef = useRef<EffectComposer | null>(null);
  const gtaoPassRef = useRef<GTAOPass | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const hemiLightRef = useRef<THREE.HemisphereLight | null>(null);
  const sunLightRef = useRef<THREE.DirectionalLight | null>(null);

  const themeRef = useRef<ThemeId>('day');
  const modeRef = useRef<MovementMode>('foot');
  const activeVehicleIdRef = useRef<number | null>(null);
  const nextFleetIdRef = useRef<number>(100);
  const cameraModeRef = useRef<CameraMode>('chase');
  const qualityRef = useRef<TextureQuality>('standard');
  const shadowsRef = useRef<boolean>(false);
  const isSoftwareGlRef = useRef<boolean>(false);

  // Transient notification & camera juice state kept in mutable refs
  const toastRef = useRef<{ text: string; timer: number; seq: number }>({
    text: '',
    timer: 0,
    seq: 0,
  });
  const camShakeRef = useRef<number>(0);
  const prevGroundedRef = useRef<boolean>(true);
  const smokeAccumRef = useRef<number>(0);
  const mapOpenRef = useRef<boolean>(false);

  // Third-person GTA orbit camera state
  const camPitchRef = useRef<number>(0.26);
  const zoomFactorRef = useRef<number>(1.0);
  const targetZoomRef = useRef<number>(1.0);
  const orbitDragRef = useRef<{ active: boolean; lastX: number; lastY: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
  });
  const camRotateKeysRef = useRef<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });

  const playerRef = useRef<Player3DState>({
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    grounded: true,
    heading: 0,
    camYaw: 0,
    steerAngle: 0,
    speed: 0,
    radius: 0.9,
    stridePhase: 0,
    wheelSpin: 0,
    stamina: 100,
    health: 100,
    sprinting: false,
    colliding: false,
  });

  // Legacy placeholder ref for syncPlayerAvatarRig (its own mesh stays hidden because drivableFleet renders all 5 vehicles)
  const dummyParkedRef = useRef<ParkedVehicleState>({
    x: 0,
    z: 0,
    heading: 0,
    steerAngle: 0,
    wheelSpin: 0,
  });

  const inputRef = useRef<InputControls3D>({
    up: false,
    down: false,
    left: false,
    right: false,
    boost: false,
    brake: false,
    jump: false,
    joyX: 0,
    joyY: 0,
  });

  const [loading, setLoading] = useState<boolean>(true);
  const [dataSource, setDataSource] = useState<'local-geojson' | 'overpass' | 'fallback'>('local-geojson');
  const [featureCounts, setFeatureCounts] = useState<Record<string, number>>({});
  const [themeId, setThemeId] = useState<ThemeId>('day');
  const [movementMode, setMovementMode] = useState<MovementMode>('foot');
  const [cameraMode, setCameraMode] = useState<CameraMode>('chase');
  const [textureQuality, setTextureQuality] = useState<TextureQuality>('standard');
  const [shadowsEnabled, setShadowsEnabled] = useState<boolean>(false);
  const [muted, setMuted] = useState<boolean>(false);
  const [contextLost, setContextLost] = useState<boolean>(false);
  const [mapOpen, setMapOpen] = useState<boolean>(false);
  const [radarSize, setRadarSize] = useState<number>(() =>
    window.innerWidth < 640 ? 128 : 176
  );

  const [hudStats, setHudStats] = useState<WorldHudStats>({
    x: 0,
    z: 0,
    speedKmh: 0,
    fps: 60,
    stamina: 100,
    health: 100,
    nearCar: false,
    nearCarLabel: 'Car',
    activeCarLabel: 'Car',
    toastText: '',
    toastSeq: 0,
  });

  useEffect(() => {
    mapOpenRef.current = mapOpen;
  }, [mapOpen]);

  const pushToast = useCallback((text: string) => {
    toastRef.current = {
      text,
      timer: 1.5,
      seq: toastRef.current.seq + 1,
    };
  }, []);

  const handleToggleMute = useCallback(() => {
    soundFx.unlock();
    const next = !soundFx.isMuted();
    soundFx.setMuted(next);
    setMuted(next);
  }, []);

  const handleHorn = useCallback(() => {
    soundFx.unlock();
    const fleet = fleetRef.current;
    const active =
      activeVehicleIdRef.current !== null && fleet
        ? fleet.vehicles.find((v) => v.id === activeVehicleIdRef.current)
        : null;
    soundFx.playHorn(active?.kind === 'cng');
  }, []);

  const toggleVehicle = useCallback(() => {
    soundFx.unlock();
    const player = playerRef.current;
    const fleet = fleetRef.current;
    if (!fleet) return;

    if (modeRef.current === 'foot') {
      const candidate = findNearestEnterableVehicle(
        fleet,
        trafficRef.current,
        player.x,
        player.z,
        CAR_ENTER_RADIUS
      );
      let target: ParkedFleetVehicle | null = null;
      if (candidate) {
        if (candidate.source === 'fleet') {
          target = candidate.vehicle;
        } else if (trafficRef.current) {
          removeCarFromTraffic(trafficRef.current, candidate.car);
          target = adoptTrafficCarIntoFleet(
            fleet,
            candidate.car,
            nextFleetIdRef.current++
          );
        }
      }
      if (target) {
        activeVehicleIdRef.current = target.id;
        modeRef.current = 'vehicle';
        setMovementMode('vehicle');
        player.x = target.x;
        player.z = target.z;
        player.y = 0;
        player.vy = 0;
        player.grounded = true;
        player.heading = target.heading;
        player.camYaw = target.heading;
        player.vx = 0;
        player.vz = 0;
        player.radius = target.radius;
        soundFx.playCarDoor();
        pushToast(`${target.label}`);
      }
    } else {
      const active = fleet.vehicles.find(
        (v) => v.id === activeVehicleIdRef.current
      );
      const world = worldRef.current;
      const sideX = Math.sin(player.heading);
      const sideZ = -Math.cos(player.heading);
      const exitOffset = active?.kind === 'cng' ? 2.4 : 3.2;
      const rawExitX = player.x + sideX * exitOffset;
      const rawExitZ = player.z + sideZ * exitOffset;

      if (active) {
        active.x = player.x;
        active.z = player.z;
        active.heading = player.heading;
        active.steerAngle = 0;
      }

      if (world) {
        const safe = findSafeSpawnPointXZ(world, rawExitX, rawExitZ, 1.3);
        const d = Math.hypot(safe.x - player.x, safe.z - player.z);
        player.x = d < 9 ? safe.x : rawExitX;
        player.z = d < 9 ? safe.z : rawExitZ;
      } else {
        player.x = rawExitX;
        player.z = rawExitZ;
      }
      player.vx = 0;
      player.vz = 0;
      player.speed = 0;
      player.radius = 0.9;
      activeVehicleIdRef.current = null;
      modeRef.current = 'foot';
      setMovementMode('foot');
      soundFx.playCarDoor();
    }
  }, [pushToast]);

  // Sync theme
  useEffect(() => {
    themeRef.current = themeId;
    const scene = sceneRef.current;
    const hemi = hemiLightRef.current;
    const sun = sunLightRef.current;
    const city = cityRef.current;
    const details = detailsRef.current;
    const rig = playerRigRef.current;
    const world = worldRef.current;

    const theme = CITY_THEMES[themeId];
    if (scene && hemi && sun) {
      scene.background = new THREE.Color(theme.skyHex);
      scene.fog = new THREE.Fog(
        theme.fogHex,
        theme.fogNear + 20,
        DRAW_DISTANCE + theme.fogFarOffset + 40
      );
      hemi.color.setHex(theme.hemiSkyHex);
      hemi.groundColor.setHex(theme.hemiGroundHex);
      hemi.intensity = theme.hemiIntensity;
      sun.color.setHex(theme.sunHex);
      sun.intensity = theme.sunIntensity;
    }
    if (skyUniformsRef.current) {
      updateSkyColors(skyUniformsRef.current, themeId);
    }
    if (city) applyThemeToCity3D(city, themeId);
    if (details) applyThemeToCityDetails(details, theme);
    if (rig) applyThemeToPlayerRig(rig, theme);
    if (world) {
      radarBaseRef.current = renderRadarBase(world, theme);
    }
  }, [themeId]);

  useEffect(() => {
    modeRef.current = movementMode;
  }, [movementMode]);

  useEffect(() => {
    cameraModeRef.current = cameraMode;
  }, [cameraMode]);

  useEffect(() => {
    shadowsRef.current = shadowsEnabled;
    const renderer = rendererRef.current;
    const sun = sunLightRef.current;
    const city = cityRef.current;
    if (renderer) {
      renderer.shadowMap.enabled = shadowsEnabled;
      renderer.shadowMap.needsUpdate = true;
    }
    if (sun) sun.castShadow = shadowsEnabled;
    if (city) setCityShadowsEnabled(city, shadowsEnabled);
  }, [shadowsEnabled]);

  useEffect(() => {
    qualityRef.current = textureQuality;
    const renderer = rendererRef.current;
    const city = cityRef.current;
    const composer = composerRef.current;
    const gtaoPass = gtaoPassRef.current;
    if (renderer) {
      const cap = textureQuality === '4k' ? 2.0 : 1.5;
      const pr = isSoftwareGlRef.current
        ? 1
        : Math.min(window.devicePixelRatio || 1, cap);
      renderer.setPixelRatio(pr);
      renderer.setSize(window.innerWidth, window.innerHeight);
      if (composer) {
        composer.setPixelRatio(pr);
        composer.setSize(window.innerWidth, window.innerHeight);
      }
      if (gtaoPass) {
        gtaoPass.setSize(window.innerWidth, window.innerHeight);
        gtaoPass.enabled = textureQuality === '4k' && !isSoftwareGlRef.current;
      }
    }
    if (city && renderer) {
      applyTextureQualityToCity3D(
        city,
        renderer.capabilities.getMaxAnisotropy(),
        textureQuality
      );
    }
  }, [textureQuality]);

  // 1. Initialize Three.js WebGLRenderer, Sky Dome, Protagonist, Particles & Game Loop
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const isSoftwareGl = detectSoftwareWebGL();
    isSoftwareGlRef.current = isSoftwareGl;
    const initialTheme = CITY_THEMES[themeRef.current];

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    const initCap = qualityRef.current === '4k' ? 2.0 : 1.5;
    renderer.setPixelRatio(
      isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, initCap)
    );
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = shadowsRef.current && !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    rendererRef.current = renderer;

    const canvasEl = renderer.domElement;
    canvasEl.style.display = 'block';
    canvasEl.style.width = '100%';
    canvasEl.style.height = '100%';
    canvasEl.style.cursor = 'grab';
    mount.appendChild(canvasEl);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const onContextRestored = () => setContextLost(false);
    canvasEl.addEventListener('webglcontextlost', onContextLost);
    canvasEl.addEventListener('webglcontextrestored', onContextRestored);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(initialTheme.skyHex);
    scene.fog = new THREE.Fog(
      initialTheme.fogHex,
      initialTheme.fogNear + 20,
      DRAW_DISTANCE + initialTheme.fogFarOffset + 40
    );
    sceneRef.current = scene;

    // Vibrant Sky Dome
    const sky = createSkyDome();
    updateSkyColors(sky.uniforms, themeRef.current);
    skyUniformsRef.current = sky.uniforms;
    scene.add(sky.mesh);

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTex = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmremGenerator.dispose();

    const camera = new THREE.PerspectiveCamera(
      58,
      window.innerWidth / window.innerHeight,
      0.4,
      2600
    );
    camera.position.set(-9, 5, 0);
    cameraRef.current = camera;

    const hemi = new THREE.HemisphereLight(
      initialTheme.hemiSkyHex,
      initialTheme.hemiGroundHex,
      initialTheme.hemiIntensity
    );
    hemi.position.set(0, 120, 0);
    scene.add(hemi);
    hemiLightRef.current = hemi;

    const sun = new THREE.DirectionalLight(
      initialTheme.sunHex,
      initialTheme.sunIntensity
    );
    sun.position.set(...initialTheme.sunPos);
    sun.castShadow = shadowsRef.current && !isSoftwareGl;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.near = 10;
    sun.shadow.camera.far = 420;
    sun.shadow.camera.left = -95;
    sun.shadow.camera.right = 95;
    sun.shadow.camera.top = 95;
    sun.shadow.camera.bottom = -95;
    sun.shadow.bias = -0.0005;
    sun.shadow.normalBias = 0.02;
    scene.add(sun);
    scene.add(sun.target);
    sunLightRef.current = sun;

    // Articulated human protagonist (vehicleRoot kept hidden; drivableFleet owns all 5 cars)
    const rig = createPlayerAvatarRig(initialTheme, shadowsRef.current);
    rig.vehicleRoot.visible = false;
    scene.add(rig.humanRoot);
    playerRigRef.current = rig;

    // Instanced particle rig (1 draw call!)
    const particles = createParticleRig();
    scene.add(particles.mesh);
    particlesRef.current = particles;

    let composer: EffectComposer | null = null;
    let gtaoPass: GTAOPass | null = null;
    let outputPass: OutputPass | null = null;

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
      const pr = Math.min(window.devicePixelRatio || 1, initCap);
      composer = new EffectComposer(renderer);
      composer.setPixelRatio(pr);
      composer.setSize(window.innerWidth, window.innerHeight);
      const renderPass = new RenderPass(scene, camera);
      gtaoPass = new GTAOPass(
        scene,
        camera,
        window.innerWidth,
        window.innerHeight
      );
      gtaoPass.output = GTAOPass.OUTPUT.Default;
      gtaoPass.blendIntensity = 0.72;
      gtaoPass.pdRings = 1;
      gtaoPass.pdSamples = 8;
      gtaoPass.updateGtaoMaterial({
        radius: 1.15,
        distanceExponent: 1.6,
        thickness: 1.3,
        distanceFallOff: 0.9,
        scale: 1.0,
        samples: 8,
      });
      gtaoPass.enabled = qualityRef.current === '4k';
      outputPass = new OutputPass();
      composer.addPass(renderPass);
      composer.addPass(gtaoPass);
      composer.addPass(outputPass);
    }
    composerRef.current = composer;
    gtaoPassRef.current = gtaoPass;

    const onResize = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      const cap = qualityRef.current === '4k' ? 2.0 : 1.5;
      const pr = isSoftwareGl
        ? 1
        : Math.min(window.devicePixelRatio || 1, cap);
      renderer.setPixelRatio(pr);
      renderer.setSize(w, h);
      if (composer) {
        composer.setPixelRatio(pr);
        composer.setSize(w, h);
      }
      if (gtaoPass) {
        gtaoPass.setSize(w, h);
      }
      setRadarSize(w < 640 ? 128 : 176);
    };
    window.addEventListener('resize', onResize);

    const onWheel = (e: WheelEvent) => {
      const factor = e.deltaY < 0 ? 0.9 : 1.12;
      targetZoomRef.current = THREE.MathUtils.clamp(
        targetZoomRef.current * factor,
        0.55,
        2.4
      );
    };
    canvasEl.addEventListener('wheel', onWheel, { passive: true });

    const onPointerDown = (e: PointerEvent) => {
      soundFx.unlock();
      orbitDragRef.current = {
        active: true,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      canvasEl.style.cursor = 'grabbing';
      canvasEl.setPointerCapture(e.pointerId);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!orbitDragRef.current.active) return;
      const dx = e.clientX - orbitDragRef.current.lastX;
      const dy = e.clientY - orbitDragRef.current.lastY;
      orbitDragRef.current.lastX = e.clientX;
      orbitDragRef.current.lastY = e.clientY;

      playerRef.current.camYaw += dx * 0.0058;
      camPitchRef.current = THREE.MathUtils.clamp(
        camPitchRef.current + dy * 0.0042,
        0.06,
        0.85
      );
    };
    const onPointerUp = (e: PointerEvent) => {
      if (orbitDragRef.current.active) {
        orbitDragRef.current.active = false;
        canvasEl.style.cursor = 'grab';
        try {
          canvasEl.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }
    };
    canvasEl.addEventListener('pointerdown', onPointerDown);
    canvasEl.addEventListener('pointermove', onPointerMove);
    canvasEl.addEventListener('pointerup', onPointerUp);
    canvasEl.addEventListener('pointercancel', onPointerUp);

    const clock = new THREE.Clock();
    let frameId = 0;
    let disposed = false;
    let fpsAccum = 0;
    let fpsFrames = 0;
    let currentFps = 60;
    let hudTimer = 0;
    let radarTimer = 0.06;

    const afterDraw = (cb: () => void) => {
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
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    };

    const tick = () => {
      if (disposed) return;
      const dt = Math.min(clock.getDelta(), 0.05);
      const elapsed = clock.elapsedTime;
      const world = worldRef.current;
      const city = cityRef.current;
      const fleet = fleetRef.current;
      const player = playerRef.current;
      const theme = CITY_THEMES[themeRef.current];

      if (world && city) {
        // Optional Q / E camera orbit keys
        const qTurn =
          (camRotateKeysRef.current.right ? 1 : 0) -
          (camRotateKeysRef.current.left ? 1 : 0);
        if (qTurn !== 0) {
          player.camYaw += qTurn * 2.1 * dt;
        }

        const inVehicle = modeRef.current === 'vehicle';
        const activeVehicle =
          inVehicle && fleet && activeVehicleIdRef.current !== null
            ? fleet.vehicles.find((v) => v.id === activeVehicleIdRef.current)
            : undefined;

        const wasGrounded = prevGroundedRef.current;
        const prevVy = player.vy;
        const prevColliding = player.colliding;

        stepPlayerPhysics3D(
          world,
          player,
          inputRef.current,
          modeRef.current,
          dt,
          activeVehicle
        );

        // Jump start / landing audio + dust puff + subtle shake
        if (!inVehicle) {
          if (wasGrounded && !player.grounded && player.vy > 5) {
            soundFx.playJump();
            spawnParticleBurst(particles, player.x, 0.25, player.z, 0xe5e0d5, 6, {
              speed: 3.5,
              upSpeed: 2.2,
              life: 0.35,
              sizeStart: 0.28,
            });
          } else if (!wasGrounded && player.grounded && prevVy < -6) {
            soundFx.playLand();
            camShakeRef.current = Math.max(camShakeRef.current, 0.22);
            spawnParticleBurst(particles, player.x, 0.22, player.z, 0xd8d2c5, 9, {
              speed: 4.5,
              upSpeed: 2.5,
              life: 0.42,
              sizeStart: 0.32,
            });
          }
        }
        prevGroundedRef.current = player.grounded;

        // Building bump audio + spark feedback
        if (!prevColliding && player.colliding && player.speed > 5) {
          soundFx.playBump(Math.min(1, player.speed / 35));
          camShakeRef.current = Math.max(
            camShakeRef.current,
            Math.min(0.45, player.speed * 0.012)
          );
          if (inVehicle) {
            spawnParticleBurst(particles, player.x, 0.85, player.z, 0xfde047, 7, {
              speed: 8,
              upSpeed: 4,
              life: 0.3,
              sizeStart: 0.2,
            });
          }
        }

        // Keep active drivable vehicle synced to player physics
        if (activeVehicle) {
          activeVehicle.x = player.x;
          activeVehicle.z = player.z;
          activeVehicle.heading = player.heading;
          activeVehicle.steerAngle = player.steerAngle;
          activeVehicle.wheelSpin = player.wheelSpin;
        }

        // Step traffic (with real stopping/queueing behind player & crashed cars) & pedestrians
        stepAmbientTraffic(
          trafficRef.current,
          dt,
          player.x,
          player.z,
          player.radius,
          elapsed
        );
        stepPedestrians(
          pedsRef.current,
          dt,
          player.x,
          player.z,
          trafficRef.current?.cars ?? [],
          inVehicle ? player.speed : 0,
          player.heading
        );

        // Exact SAT OBB vehicle-to-NPC collision: zero phantom side hits, smooth door-to-door overtaking!
        if (trafficRef.current) {
          const cars = trafficRef.current.cars;
          const playerMass = inVehicle
            ? activeVehicle?.mass ?? 1.85
            : 0.14;
          const pHL = inVehicle ? activeVehicle?.halfL ?? 2.4 : 0.45;
          const pHW = inVehicle ? activeVehicle?.halfW ?? 0.96 : 0.45;
          for (let i = 0; i < cars.length; i++) {
            const c = cars[i];

            // Only emit hood smoke when a vehicle has taken serious cumulative damage (>= 72%)
            if (c.hazardTimer > 0 && c.damage >= 0.72) {
              c.smokeTimer += dt;
              if (c.smokeTimer > 0.24) {
                c.smokeTimer = 0;
                const hoodX = c.x + Math.cos(c.heading) * (c.kind === 'bus' ? 3.2 : 1.15);
                const hoodZ = c.z + Math.sin(c.heading) * (c.kind === 'bus' ? 3.2 : 1.15);
                spawnParticleBurst(particles, hoodX, 1.15, hoodZ, 0xcbd5e1, 1, {
                  speed: 0.7,
                  upSpeed: 1.9,
                  life: 0.9,
                  sizeStart: 0.34,
                  sizeEnd: 0.9,
                  gravity: -1.4,
                });
              }
            }

            const obb = checkObbOverlap(
              player.x,
              player.z,
              player.heading,
              pHL,
              pHW,
              c.visX,
              c.visZ,
              c.visHeading,
              c.halfL,
              c.halfW
            );
            if (obb && obb.depth > 0.001) {
              const nx = obb.nx;
              const nz = obb.nz;
              const push = obb.depth;
              const sharePlayer = inVehicle
                ? Math.max(0.2, Math.min(0.82, c.mass / (playerMass + c.mass)))
                : 0.96;
              player.x += nx * push * sharePlayer;
              player.z += nz * push * sharePlayer;

              const hit = applyImpactToTrafficCar(
                c,
                nx,
                nz,
                player.vx,
                player.vz,
                inVehicle,
                playerMass
              );

              if (inVehicle) {
                // Mass-balanced GTA 6 collision response (light scrapes barely slow a heavy SUV)
                const isLightTap = hit.impactSpeed < 11;
                const vn = player.vx * nx + player.vz * nz;
                if (vn < 0) {
                  const restitution = isLightTap ? 0.14 : 0.24;
                  const j = -(1 + restitution) * vn * (c.mass / (playerMass + c.mass));
                  player.vx += nx * j;
                  player.vz += nz * j;
                  const scrub = isLightTap ? 0.95 : 0.86;
                  player.vx *= scrub;
                  player.vz *= scrub;
                } else {
                  player.vx += nx * (isLightTap ? 0.9 : 2.0);
                  player.vz += nz * (isLightTap ? 0.9 : 2.0);
                }

                const impactMag = Math.min(1.2, Math.max(0.22, hit.impactSpeed / 24));
                if (isLightTap) {
                  soundFx.playBump(Math.min(0.65, impactMag + 0.15));
                } else {
                  soundFx.playCrash(impactMag);
                }
                if (hit.shouldHonk) {
                  soundFx.playHorn(hit.isCng);
                }
                camShakeRef.current = Math.max(
                  camShakeRef.current,
                  isLightTap
                    ? Math.min(0.22, 0.08 + impactMag * 0.18)
                    : Math.min(0.58, 0.18 + impactMag * 0.38)
                );
                spawnParticleBurst(
                  particles,
                  hit.contactX,
                  0.92,
                  hit.contactZ,
                  0xfbbf24,
                  Math.round(8 + impactMag * 10),
                  { speed: 9.5, upSpeed: 4.8, life: 0.36, sizeStart: 0.22 }
                );
                spawnParticleBurst(
                  particles,
                  hit.contactX,
                  0.8,
                  hit.contactZ,
                  0xd6d3d1,
                  5,
                  { speed: 3.8, upSpeed: 2.8, life: 0.52, sizeStart: 0.38 }
                );
              } else {
                // On foot: gently step back and hear car brake/honk
                player.vx += nx * 4.5;
                player.vz += nz * 4.5;
                soundFx.playBump(0.45);
                if (hit.shouldHonk) soundFx.playHorn(hit.isCng);
                camShakeRef.current = Math.max(camShakeRef.current, 0.16);
              }
            }
          }
        }

        // Realistic pedestrian collision / stumble reaction
        if (pedsRef.current) {
          const peds = pedsRef.current.npcs;
          for (let i = 0; i < peds.length; i++) {
            const p = peds[i];
            const dx = p.x - player.x;
            const dz = p.z - player.z;
            const minD = player.radius + p.radius;
            const dSq = dx * dx + dz * dz;
            if (dSq < minD * minD && dSq > 0.0001) {
              const d = Math.sqrt(dSq);
              const nx = dx / d;
              const nz = dz / d;
              const speed = player.speed;
              if (p.stunTimer <= 0.1 && speed > 2.2) {
                hitPedestrian(p, nx, nz, speed);
                if (inVehicle && speed > 6) {
                  soundFx.playBump(Math.min(0.85, speed / 24));
                  camShakeRef.current = Math.max(camShakeRef.current, 0.18);
                  player.vx *= 0.94;
                  player.vz *= 0.94;
                  spawnParticleBurst(particles, p.x, 0.65, p.z, 0xd9d2c5, 5, {
                    speed: 3.2,
                    upSpeed: 2.1,
                    life: 0.38,
                    sizeStart: 0.28,
                  });
                }
              } else if (!inVehicle) {
                const push = (minD - d) * 0.5;
                player.x -= nx * push;
                player.z -= nz * push;
              }
            }
          }
        }

        // Drift tire smoke & sprint footstep dust
        const drifting =
          inVehicle &&
          (inputRef.current.brake || Math.abs(player.steerAngle) > 0.6) &&
          player.speed > 13;
        smokeAccumRef.current += dt;
        if (drifting && smokeAccumRef.current > 0.045) {
          smokeAccumRef.current = 0;
          const backX = player.x - Math.cos(player.heading) * 1.6;
          const backZ = player.z - Math.sin(player.heading) * 1.6;
          spawnParticleBurst(particles, backX, 0.25, backZ, 0xe2e8f0, 2, {
            speed: 2.2,
            upSpeed: 1.8,
            life: 0.48,
            sizeStart: 0.42,
            sizeEnd: 0.08,
            gravity: -2,
          });
        } else if (
          !inVehicle &&
          player.sprinting &&
          player.grounded &&
          player.speed > 10 &&
          smokeAccumRef.current > 0.14
        ) {
          smokeAccumRef.current = 0;
          spawnParticleBurst(particles, player.x, 0.18, player.z, 0xd9d2c5, 1, {
            speed: 1.6,
            upSpeed: 1.1,
            life: 0.32,
            sizeStart: 0.24,
            gravity: 0,
          });
        }

        if (toastRef.current.timer > 0) {
          toastRef.current.timer = Math.max(0, toastRef.current.timer - dt);
          if (toastRef.current.timer === 0) toastRef.current.text = '';
        }

        stepParticles(particles, dt);

        // Update continuous Web Audio SFX
        soundFx.updateContinuous(
          inVehicle,
          activeVehicle?.kind ?? 'coupe',
          player.speed,
          inputRef.current.boost,
          drifting,
          !inVehicle && player.speed > 1.2,
          player.sprinting,
          player.grounded
        );

        // Smooth camera auto-follow (fast while driving, gentle while walking so keyboard-only feels awesome!)
        if (!orbitDragRef.current.active && qTurn === 0) {
          let diff = player.heading - player.camYaw;
          while (diff > Math.PI) diff -= Math.PI * 2;
          while (diff < -Math.PI) diff += Math.PI * 2;

          if (inVehicle && player.speed > 2.2) {
            player.camYaw += diff * Math.min(1, dt * 4.2);
          } else if (
            !inVehicle &&
            player.speed > 1.5 &&
            (inputRef.current.left || inputRef.current.right) &&
            !inputRef.current.down
          ) {
            player.camYaw += diff * Math.min(1, dt * 1.45);
          }
        }

        // Sync human avatar & fleet vehicles
        syncPlayerAvatarRig(
          rig,
          player,
          dummyParkedRef.current,
          modeRef.current,
          inputRef.current.brake || inputRef.current.down,
          theme,
          elapsed
        );
        if (fleet) {
          // GTA 6 suspension weight transfer (body roll in corners, nose squat/dive on throttle/brake)
          const speedNorm = Math.min(1, player.speed / 22);
          const bodyRoll = inVehicle ? player.steerAngle * speedNorm * 0.055 : 0;
          const brakingNow = inputRef.current.brake || inputRef.current.down;
          const bodyPitch = inVehicle
            ? brakingNow && player.speed > 1.2
              ? -0.036 * speedNorm
              : inputRef.current.up && player.speed < 34
                ? inputRef.current.boost
                  ? 0.032
                  : 0.018
                : 0
            : 0;
          syncDrivableFleet(
            fleet,
            activeVehicleIdRef.current,
            brakingNow,
            theme,
            bodyRoll,
            bodyPitch,
            dt
          );
        }

        // Keep sky dome centered on player
        sky.mesh.position.set(player.x, 0, player.z);

        // Chunk distance culling
        updateChunkVisibility(city, player.x, player.z, DRAW_DISTANCE);

        if (shadowsRef.current) {
          sun.position.set(
            player.x + theme.sunPos[0],
            theme.sunPos[1],
            player.z + theme.sunPos[2]
          );
          sun.target.position.set(player.x, 0, player.z);
          sun.target.updateMatrixWorld();
        }

        // Smooth GTA third-person orbit camera + subtle micro camera shake
        zoomFactorRef.current = THREE.MathUtils.damp(
          zoomFactorRef.current,
          targetZoomRef.current,
          9,
          dt
        );
        const zf = zoomFactorRef.current;

        if (cameraModeRef.current === 'chase') {
          const baseDist = inVehicle
            ? activeVehicle?.kind === 'cng'
              ? 10.5
              : 13.8
            : 7.9;
          const dist = baseDist * zf;
          const pitch = camPitchRef.current;
          const horiz = Math.cos(pitch) * dist;
          const vert = Math.sin(pitch) * dist + (inVehicle ? 2.5 : 2.35);

          const fx = Math.cos(player.camYaw);
          const fz = Math.sin(player.camYaw);

          _camDesired.set(
            player.x - fx * horiz,
            Math.max(1.8, player.y + vert),
            player.z - fz * horiz
          );
          _camLookAt.set(
            player.x + fx * (inVehicle ? 5.8 : 2.5),
            player.y + (inVehicle ? 1.55 : 1.75),
            player.z + fz * (inVehicle ? 5.8 : 2.5)
          );
        } else {
          _camDesired.set(player.x, 52 * zf, player.z + 30 * zf);
          _camLookAt.set(player.x, 0, player.z);
        }

        camera.position.x = THREE.MathUtils.damp(
          camera.position.x,
          _camDesired.x,
          12,
          dt
        );
        camera.position.y = THREE.MathUtils.damp(
          camera.position.y,
          _camDesired.y,
          12,
          dt
        );
        camera.position.z = THREE.MathUtils.damp(
          camera.position.z,
          _camDesired.z,
          12,
          dt
        );

        if (camShakeRef.current > 0.005) {
          const s = camShakeRef.current;
          camera.position.x += (Math.random() - 0.5) * s;
          camera.position.y += (Math.random() - 0.5) * s * 0.7;
          camera.position.z += (Math.random() - 0.5) * s;
          camShakeRef.current = Math.max(0, camShakeRef.current - dt * 1.9);
        }

        camera.lookAt(_camLookAt);

        // Dynamic GTA sprint/drive FOV kick
        const targetFov =
          cameraModeRef.current === 'chase'
            ? inVehicle
              ? 58 + Math.min(13, player.speed * 0.34)
              : player.sprinting
                ? 65
                : 57
            : 50;
        if (Math.abs(camera.fov - targetFov) > 0.1) {
          camera.fov = THREE.MathUtils.damp(camera.fov, targetFov, 7, dt);
          camera.updateProjectionMatrix();
        }

        // Rotating zoomed GTA minimap (throttled to ~20 Hz for smooth FPS)
        radarTimer += dt;
        const radarCanvas = radarCanvasRef.current;
        const radarBase = radarBaseRef.current;
        if (radarTimer >= 0.05 && radarCanvas && radarBase) {
          radarTimer = 0;
          const rCtx = radarCanvas.getContext('2d');
          if (rCtx) {
            const cssSz = window.innerWidth < 640 ? 128 : 176;
            const rDpr = Math.min(window.devicePixelRatio || 1, 1.5);
            const expectedPx = Math.round(cssSz * rDpr);
            if (radarCanvas.width !== expectedPx) {
              radarCanvas.width = expectedPx;
              radarCanvas.height = expectedPx;
            }
            renderGtaMinimap(
              rCtx,
              radarBase,
              world,
              theme,
              player,
              fleet?.vehicles ?? [],
              activeVehicleIdRef.current,
              trafficRef.current?.cars ?? [],
              pedsRef.current?.npcs ?? [],
              cssSz,
              rDpr
            );
          }
        }
      }

      if (!isSoftwareGl && composer && gtaoPass && gtaoPass.enabled) {
        composer.render();
      } else {
        renderer.render(scene, camera);
      }

      fpsAccum += dt;
      fpsFrames += 1;
      hudTimer += dt;
      if (fpsAccum >= 0.5) {
        currentFps = Math.round(fpsFrames / fpsAccum);
        fpsAccum = 0;
        fpsFrames = 0;
      }
      if (hudTimer >= 0.12 && world) {
        hudTimer = 0;
        const nearTarget =
          modeRef.current === 'foot'
            ? findNearestEnterableVehicle(
                fleet,
                trafficRef.current,
                player.x,
                player.z,
                CAR_ENTER_RADIUS
              )
            : null;
        const nearLabel = nearTarget
          ? nearTarget.source === 'fleet'
            ? nearTarget.vehicle.label
            : nearTarget.label
          : 'Car';
        const activeCar =
          activeVehicleIdRef.current !== null && fleet
            ? fleet.vehicles.find((v) => v.id === activeVehicleIdRef.current)
            : null;

        setHudStats({
          x: player.x,
          z: player.z,
          speedKmh: player.speed * 3.6,
          fps: currentFps,
          stamina: player.stamina,
          health: player.health,
          nearCar: nearTarget !== null,
          nearCarLabel: nearLabel,
          activeCarLabel: activeCar?.label ?? 'Car',
          toastText: toastRef.current.text,
          toastSeq: toastRef.current.seq,
        });
      }

      if (isSoftwareGl) {
        afterDraw(tick);
      } else {
        frameId = requestAnimationFrame(tick);
      }
    };

    if (isSoftwareGl) {
      frameId = window.setTimeout(tick, 16);
    } else {
      frameId = requestAnimationFrame(tick);
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      window.removeEventListener('resize', onResize);
      canvasEl.removeEventListener('wheel', onWheel);
      canvasEl.removeEventListener('pointerdown', onPointerDown);
      canvasEl.removeEventListener('pointermove', onPointerMove);
      canvasEl.removeEventListener('pointerup', onPointerUp);
      canvasEl.removeEventListener('pointercancel', onPointerUp);
      canvasEl.removeEventListener('webglcontextlost', onContextLost);
      canvasEl.removeEventListener('webglcontextrestored', onContextRestored);

      soundFx.dispose();

      if (trafficRef.current) {
        scene.remove(trafficRef.current.root);
        disposeAmbientTraffic(trafficRef.current);
        trafficRef.current = null;
      }
      if (vehicleGlbsRef.current) {
        disposeVehicleGlbTemplates(vehicleGlbsRef.current);
        vehicleGlbsRef.current = null;
      }
      if (modernBldgsRef.current) {
        scene.remove(modernBldgsRef.current.root);
        disposeModernResidentialBuildings(modernBldgsRef.current);
        modernBldgsRef.current = null;
      }
      if (pedsRef.current) {
        scene.remove(pedsRef.current.root);
        disposePedestrians(pedsRef.current);
        pedsRef.current = null;
      }
      if (fleetRef.current) {
        scene.remove(fleetRef.current.root);
        disposeDrivableFleet(fleetRef.current);
        fleetRef.current = null;
      }
      if (detailsRef.current) {
        scene.remove(detailsRef.current.root);
        disposeCityDetails(detailsRef.current);
        detailsRef.current = null;
      }
      if (cityRef.current) {
        scene.remove(cityRef.current.root);
        disposeCity3D(cityRef.current);
        cityRef.current = null;
      }
      scene.remove(particles.mesh);
      disposeParticleRig(particles);
      particlesRef.current = null;

      scene.remove(rig.humanRoot);
      disposePlayerAvatarRig(rig);
      sky.geo.dispose();
      sky.mat.dispose();
      envTex.dispose();
      if (gtaoPass) gtaoPass.dispose();
      if (outputPass) outputPass.dispose();
      if (composer) composer.dispose();
      composerRef.current = null;
      gtaoPassRef.current = null;
      renderer.dispose();
      if (canvasEl.parentNode === mount) {
        mount.removeChild(canvasEl);
      }
    };
  }, [pushToast]);

  // 2. Load Full Mirpur 1216 Open-World Map, Props, Fleet, Traffic, Pedestrians & Missions
  useEffect(() => {
    const abortController = new AbortController();
    let active = true;
    setLoading(true);

    loadDhakaZone(FIXED_ZONE, abortController.signal)
      .then((world) => {
        if (!active) return;
        const scene = sceneRef.current;
        const renderer = rendererRef.current;
        const camera = cameraRef.current;
        if (!scene || !renderer || !camera) return;

        if (cityRef.current) {
          scene.remove(cityRef.current.root);
          disposeCity3D(cityRef.current);
        }
        if (detailsRef.current) {
          scene.remove(detailsRef.current.root);
          disposeCityDetails(detailsRef.current);
        }
        if (trafficRef.current) {
          scene.remove(trafficRef.current.root);
          disposeAmbientTraffic(trafficRef.current);
        }
        if (pedsRef.current) {
          scene.remove(pedsRef.current.root);
          disposePedestrians(pedsRef.current);
        }
        if (fleetRef.current) {
          scene.remove(fleetRef.current.root);
          disposeDrivableFleet(fleetRef.current);
        }

        if (modernBldgsRef.current) {
          scene.remove(modernBldgsRef.current.root);
          disposeModernResidentialBuildings(modernBldgsRef.current);
          modernBldgsRef.current = null;
        }

        const theme = CITY_THEMES[themeRef.current];
        const modernBuildingIds = selectModernBuildingIds(world, 4);
        const builtCity = buildCity3D(
          world,
          theme,
          renderer.capabilities.getMaxAnisotropy(),
          shadowsRef.current,
          qualityRef.current,
          modernBuildingIds
        );
        scene.add(builtCity.root);
        cityRef.current = builtCity;
        worldRef.current = world;

        // Replace ONLY those 4 selected residential lots with modern_residential_building.glb
        buildModernResidentialBuildings(
          world,
          modernBuildingIds,
          shadowsRef.current,
          abortController.signal
        ).then((rig) => {
          if (!rig) return;
          if (!active) {
            disposeModernResidentialBuildings(rig);
            return;
          }
          if (modernBldgsRef.current) {
            scene.remove(modernBldgsRef.current.root);
            disposeModernResidentialBuildings(modernBldgsRef.current);
          }
          scene.add(rig.root);
          modernBldgsRef.current = rig;
          console.info(`[GLB Buildings] placed=${rig.count}`);
        });

        // Lived-in Dhaka rooftop tanks, stair rooms, hospitals, schools, tin sheds, canals, bridges & props
        const details = buildCityDetails(
          world,
          theme,
          shadowsRef.current,
          renderer.capabilities.getMaxAnisotropy(),
          qualityRef.current
        );
        scene.add(details.root);
        detailsRef.current = details;

        setDataSource(world.source);
        setFeatureCounts(world.datasetStats.featureKindCounts || {});

        const srcTag =
          world.source === 'local-geojson'
            ? 'mirpur_map.json'
            : world.source === 'overpass'
              ? 'Overpass'
              : 'Fallback';
        console.info(
          `[3D Map] source=${srcTag} | hospital=${details.featureMeshCounts.hospital} school=${details.featureMeshCounts.school} mosque=${details.featureMeshCounts.mosque} church=${details.featureMeshCounts.church} market=${details.featureMeshCounts.market} civic=${details.featureMeshCounts.civic} tin_shed=${details.featureMeshCounts.tin_shed} residential_apt=${builtCity.renderedCounts.residential_apt} commercial=${builtCity.renderedCounts.commercial} canal_water=${details.featureMeshCounts.canal_water} bridge=${details.featureMeshCounts.bridge} park=${details.featureMeshCounts.park}`
        );

        // 88 varied Dhaka ambient GLB vehicles (Hiace, Townace, Ambulance, default Nissan Patrol, DMP Police Pickup) + 4-car VIP escort protocol convoy
        const traffic = createAmbientTraffic(world, 88);
        scene.add(traffic.root);
        trafficRef.current = traffic;

        // 165 lively animated human NPC pedestrians streamed across all Mirpur sidewalks & shoulders
        const peds = createPedestrians(world, 165);
        scene.add(peds.root);
        pedsRef.current = peds;

        // 5 drivable parked vehicles (Player's primary VIP Black Land Cruiser at spawn, Green CNG, Crimson Racer, Yellow Cab, Blue Hatch)
        const fleet = createDrivableFleet(world, theme, shadowsRef.current);
        scene.add(fleet.root);
        fleetRef.current = fleet;

        // Asynchronously load uploaded GLB models & swap into NPC traffic, VIP convoy, AND player's Black Land Cruiser
        loadVehicleGlbTemplates(abortController.signal).then((templates) => {
          if (!active) {
            disposeVehicleGlbTemplates(templates);
            return;
          }
          if (vehicleGlbsRef.current) {
            disposeVehicleGlbTemplates(vehicleGlbsRef.current);
          }
          vehicleGlbsRef.current = templates;
          const swapped = attachGlbModelsToTraffic(trafficRef.current, templates);
          const lcAttached = attachGlbToFleetVehicle(fleetRef.current, templates);
          const loadedKeys = Object.keys(templates.models).join(',');
          console.info(
            `[GLB Vehicles] loaded=[${loadedKeys}] trafficAttached=${swapped} playerLandCruiser=${lcAttached}`
          );
        });

        // Spawn human protagonist on a clear center road
        playerRef.current.x = world.spawnPoint.x;
        playerRef.current.y = 0;
        playerRef.current.z = world.spawnPoint.z;
        playerRef.current.vx = 0;
        playerRef.current.vy = 0;
        playerRef.current.vz = 0;
        playerRef.current.grounded = true;
        playerRef.current.heading = 0;
        playerRef.current.camYaw = 0;
        playerRef.current.radius = 0.9;

        camera.position.set(
          world.spawnPoint.x - 8,
          4.2,
          world.spawnPoint.z
        );
        camera.lookAt(world.spawnPoint.x + 2, 1.75, world.spawnPoint.z);

        radarBaseRef.current = renderRadarBase(world, theme);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
      });

    return () => {
      active = false;
      abortController.abort();
    };
  }, []);

  // 3. Keyboard controls (WASD, Arrows, Shift sprint/boost, Space jump/drift, F car, H horn, M mute, Q/E look, C cam)
  useEffect(() => {
    const setKey = (code: string, pressed: boolean) => {
      const inp = inputRef.current;
      switch (code) {
        case 'KeyW':
        case 'ArrowUp':
          inp.up = pressed;
          break;
        case 'KeyS':
        case 'ArrowDown':
          inp.down = pressed;
          break;
        case 'KeyA':
        case 'ArrowLeft':
          inp.left = pressed;
          break;
        case 'KeyD':
        case 'ArrowRight':
          inp.right = pressed;
          break;
        case 'ShiftLeft':
        case 'ShiftRight':
          inp.boost = pressed;
          break;
        case 'Space':
          inp.brake = pressed;
          inp.jump = pressed;
          break;
        case 'KeyQ':
          camRotateKeysRef.current.left = pressed;
          break;
        case 'KeyE':
          camRotateKeysRef.current.right = pressed;
          break;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      soundFx.unlock();
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (e.code === 'Space' || e.code.startsWith('Arrow')) {
        e.preventDefault();
      }
      if (e.code === 'Escape' && mapOpenRef.current) {
        setMapOpen(false);
        return;
      }
      if ((e.code === 'Tab' || e.code === 'KeyG') && !e.repeat) {
        e.preventDefault();
        setMapOpen((open) => !open);
        return;
      }
      if (mapOpenRef.current) return;
      if (e.code === 'KeyF' && !e.repeat) {
        toggleVehicle();
        return;
      }
      if (e.code === 'KeyH' && !e.repeat) {
        handleHorn();
        return;
      }
      if (e.code === 'KeyM' && !e.repeat) {
        handleToggleMute();
        return;
      }
      if (e.code === 'KeyC' && !e.repeat) {
        setCameraMode((m) => (m === 'chase' ? 'top' : 'chase'));
        return;
      }
      setKey(e.code, true);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      setKey(e.code, false);
    };

    const onBlur = () => {
      inputRef.current = {
        up: false,
        down: false,
        left: false,
        right: false,
        boost: false,
        brake: false,
        jump: false,
        joyX: 0,
        joyY: 0,
      };
      camRotateKeysRef.current = { left: false, right: false };
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [handleHorn, handleToggleMute, toggleVehicle]);

  const handleResetSpawn = useCallback(() => {
    const world = worldRef.current;
    if (!world) return;
    playerRef.current.x = world.spawnPoint.x;
    playerRef.current.y = 0;
    playerRef.current.z = world.spawnPoint.z;
    playerRef.current.vx = 0;
    playerRef.current.vy = 0;
    playerRef.current.vz = 0;
    playerRef.current.grounded = true;
    playerRef.current.heading = 0;
    playerRef.current.camYaw = 0;
    if (modeRef.current === 'vehicle' && fleetRef.current && activeVehicleIdRef.current !== null) {
      const v = fleetRef.current.vehicles.find((fv) => fv.id === activeVehicleIdRef.current);
      if (v) {
        v.x = world.spawnPoint.x;
        v.z = world.spawnPoint.z;
        v.heading = 0;
        playerRef.current.radius = v.radius;
      }
    } else {
      playerRef.current.radius = 0.9;
    }
  }, []);

  const handleTeleport = useCallback(
    (targetX: number, targetZ: number, label?: string) => {
      const world = worldRef.current;
      if (!world) return;
      const inVehicle = modeRef.current === 'vehicle';
      const clearance = inVehicle ? 3.2 : 1.5;
      const safe = findSafeSpawnPointXZ(world, targetX, targetZ, clearance);
      playerRef.current.x = safe.x;
      playerRef.current.y = 0;
      playerRef.current.z = safe.z;
      playerRef.current.vx = 0;
      playerRef.current.vy = 0;
      playerRef.current.vz = 0;
      playerRef.current.grounded = true;
      if (inVehicle && fleetRef.current && activeVehicleIdRef.current !== null) {
        const v = fleetRef.current.vehicles.find(
          (fv) => fv.id === activeVehicleIdRef.current
        );
        if (v) {
          v.x = safe.x;
          v.z = safe.z;
        }
      }
      if (label) {
        pushToast(label);
      }
    },
    [pushToast]
  );

  const handleJoystickChange = useCallback((jx: number, jy: number) => {
    soundFx.unlock();
    inputRef.current.joyX = jx;
    inputRef.current.joyY = jy;
  }, []);

  const handleTouchSprintChange = useCallback((pressed: boolean) => {
    soundFx.unlock();
    inputRef.current.boost = pressed;
  }, []);

  const handleTouchJumpChange = useCallback((pressed: boolean) => {
    soundFx.unlock();
    inputRef.current.jump = pressed;
    inputRef.current.brake = pressed;
  }, []);

  const theme = CITY_THEMES[themeId];

  return (
    <main
      className="relative h-screen w-screen overflow-hidden"
      style={{
        backgroundColor: `#${theme.skyHex.toString(16).padStart(6, '0')}`,
      }}
    >
      {/* Dedicated isolated WebGL mount */}
      <div ref={mountRef} className="fixed inset-0 h-full w-full" />

      <WorldHud
        themeId={themeId}
        onThemeChange={setThemeId}
        movementMode={movementMode}
        onToggleVehicle={toggleVehicle}
        onHorn={handleHorn}
        cameraMode={cameraMode}
        onCameraModeChange={setCameraMode}
        textureQuality={textureQuality}
        onTextureQualityChange={setTextureQuality}
        shadowsEnabled={shadowsEnabled}
        onToggleShadows={() => setShadowsEnabled((s) => !s)}
        muted={muted}
        onToggleMute={handleToggleMute}
        onResetSpawn={handleResetSpawn}
        radarCanvasRef={radarCanvasRef}
        radarSize={radarSize}
        onOpenMap={() => setMapOpen(true)}
        onJoystickChange={handleJoystickChange}
        onTouchSprintChange={handleTouchSprintChange}
        onTouchJumpChange={handleTouchJumpChange}
        dataSource={dataSource}
        featureCounts={featureCounts}
        stats={hudStats}
      />

      <FullMapModal
        open={mapOpen}
        onClose={() => setMapOpen(false)}
        world={worldRef.current}
        radarBase={radarBaseRef.current}
        theme={theme}
        playerRef={playerRef}
        fleet={fleetRef.current?.vehicles ?? []}
        activeVehicleId={activeVehicleIdRef.current}
        traffic={trafficRef.current?.cars ?? []}
        pedestrians={pedsRef.current?.npcs ?? []}
        onTeleport={handleTeleport}
      />

      {loading && (
        <div className="pointer-events-none fixed inset-0 z-20 flex items-center justify-center bg-slate-950/60">
          <div className="rounded-xl border border-slate-800 bg-slate-950/95 px-6 py-4 text-center text-slate-100 shadow-xl">
            <p className="text-sm font-semibold tracking-tight">Mirpur 1216</p>
            <p className="mt-1 text-xs text-slate-400">
              Loading city streets &amp; buildings...
            </p>
          </div>
        </div>
      )}

      {contextLost && (
        <div className="fixed inset-0 z-30 flex items-center justify-center bg-slate-950/90 p-4 text-slate-100">
          <div className="rounded-xl border border-slate-800 bg-slate-900 px-5 py-4 text-center">
            <p className="text-sm font-semibold">WebGL context paused</p>
            <p className="mt-1 text-xs text-slate-400">
              Restoring 3D graphics hardware context...
            </p>
          </div>
        </div>
      )}
    </main>
  );
}
