import * as THREE from 'three';
import { findSafeSpawnPointXZ } from '../services/overpassClient';
import type { CityTheme } from './themes';
import type { ZoneWorldData } from '../types/world';

import {
  instantiateVehicleWithWheels,
  type VehicleGlbTemplates,
} from './vehicleGlbLoader';
import type { AmbientCar } from './ambientTraffic';

export type VehicleKind =
  | 'land_cruiser'
  | 'coupe'
  | 'cng'
  | 'cab'
  | 'racer'
  | 'hatch'
  | 'hiace'
  | 'townace'
  | 'ambulance'
  | 'patrol'
  | 'police'
  | 'bd_police'
  | 'vip_patrol'
  | 'vip_lc';

export interface ParkedFleetVehicle {
  id: number;
  kind: VehicleKind;
  label: string;
  x: number;
  z: number;
  heading: number;
  steerAngle: number;
  wheelSpin: number;
  maxSpeed: number;
  boostSpeed: number;
  accel: number;
  turnRate: number;
  radius: number;
  halfL: number;
  halfW: number;
  wheelbase: number;
  mass: number;
  group: THREE.Group;
  frontWheelHubs: THREE.Group[];
  wheelMeshes: THREE.Group[];
  headlightCones: THREE.Group;
  tailLightMat: THREE.MeshStandardMaterial;
  radarColor: string;
  glbAttached?: boolean;
  bodyRoll?: number;
  bodyPitch?: number;
}

export interface DrivableFleetRig {
  root: THREE.Group;
  vehicles: ParkedFleetVehicle[];
  disposables: Array<{ dispose: () => void }>;
}

function createShadowTex(): THREE.CanvasTexture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(32, 32, 3, 32, 32, 30);
  g.addColorStop(0, 'rgba(0,0,0,0.48)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

interface FleetSpec {
  kind: VehicleKind;
  label: string;
  bodyHex: number;
  accentHex: number;
  maxSpeed: number;
  boostSpeed: number;
  accel: number;
  turnRate: number;
  radius: number;
  halfL: number;
  halfW: number;
  wheelbase: number;
  radarColor: string;
  offsetX: number;
  offsetZ: number;
}

const FLEET_SPECS: FleetSpec[] = [
  {
    kind: 'land_cruiser',
    label: 'Toyota Land Cruiser',
    bodyHex: 0x0c0e13,
    accentHex: 0x1e293b,
    maxSpeed: 38.9, // 140 km/h cruise
    boostSpeed: 50.0, // 180 km/h factory top speed
    accel: 5.8,
    turnRate: 2.3,
    radius: 2.4,
    halfL: 2.62,
    halfW: 1.02,
    wheelbase: 2.85,
    radarColor: '#f8fafc',
    offsetX: 6.2,
    offsetZ: 2.4,
  },
  {
    kind: 'cng',
    label: 'CNG',
    bodyHex: 0x15803d,
    accentHex: 0xfacc15,
    maxSpeed: 13.9, // 50 km/h
    boostSpeed: 16.7, // 60 km/h
    accel: 2.6,
    turnRate: 3.1,
    radius: 1.4,
    halfL: 1.4,
    halfW: 0.72,
    wheelbase: 1.85,
    radarColor: '#22c55e',
    offsetX: -14,
    offsetZ: 10,
  },
  {
    kind: 'racer',
    label: 'Racer',
    bodyHex: 0xe11d48,
    accentHex: 0xffffff,
    maxSpeed: 44.4, // 160 km/h
    boostSpeed: 61.1, // 220 km/h
    accel: 8.4,
    turnRate: 2.55,
    radius: 2.2,
    halfL: 2.3,
    halfW: 0.95,
    wheelbase: 2.65,
    radarColor: '#f43f5e',
    offsetX: 46,
    offsetZ: -26,
  },
  {
    kind: 'cab',
    label: 'Cab',
    bodyHex: 0xf59e0b,
    accentHex: 0x111827,
    maxSpeed: 31.9, // 115 km/h
    boostSpeed: 38.9, // 140 km/h
    accel: 4.6,
    turnRate: 2.4,
    radius: 2.2,
    halfL: 2.25,
    halfW: 0.92,
    wheelbase: 2.55,
    radarColor: '#facc15',
    offsetX: -52,
    offsetZ: -38,
  },
  {
    kind: 'hatch',
    label: 'Hatch',
    bodyHex: 0x2563eb,
    accentHex: 0xe2e8f0,
    maxSpeed: 31.9, // 115 km/h
    boostSpeed: 38.9, // 140 km/h
    accel: 4.8,
    turnRate: 2.5,
    radius: 2.15,
    halfL: 2.18,
    halfW: 0.9,
    wheelbase: 2.48,
    radarColor: '#60a5fa',
    offsetX: 28,
    offsetZ: 64,
  },
];

export function createDrivableFleet(
  world: ZoneWorldData,
  theme: CityTheme,
  shadowsEnabled: boolean
): DrivableFleetRig {
  const root = new THREE.Group();
  const disposables: Array<{ dispose: () => void }> = [];

  const shadowTex = createShadowTex();
  const shadowMat = new THREE.MeshBasicMaterial({
    map: shadowTex,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
  });
  const chassisMat = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    roughness: 0.78,
    metalness: 0.2,
  });
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    roughness: 0.1,
    metalness: 0.35,
  });
  const tireMat = new THREE.MeshStandardMaterial({
    color: 0x111827,
    roughness: 0.88,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0xd1d5db,
    roughness: 0.2,
    metalness: 0.85,
  });
  const headlightMat = new THREE.MeshBasicMaterial({ color: 0xfef9c3 });
  const coneMat = new THREE.MeshBasicMaterial({
    color: 0xfef08a,
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const coneGeo = new THREE.ConeGeometry(4.6, 21, 10, 1, true);
  coneGeo.translate(0, -10.5, 0);
  coneGeo.rotateZ(Math.PI / 2);

  // Car hull
  const hullShape = new THREE.Shape();
  hullShape.moveTo(-2.4, 0);
  hullShape.lineTo(2.4, 0);
  hullShape.lineTo(2.3, 0.62);
  hullShape.lineTo(1.2, 0.78);
  hullShape.lineTo(0.55, 1.32);
  hullShape.lineTo(-1.22, 1.32);
  hullShape.lineTo(-2.12, 0.82);
  hullShape.lineTo(-2.4, 0.58);
  hullShape.closePath();

  const hullGeo = new THREE.ExtrudeGeometry(hullShape, {
    depth: 1.94,
    bevelEnabled: true,
    bevelThickness: 0.13,
    bevelSize: 0.09,
    bevelSegments: 2,
  });
  hullGeo.translate(0, 0, -0.97);

  const carChassisGeo = new THREE.BoxGeometry(5.0, 0.34, 2.3);
  const carGlassGeo = new THREE.BoxGeometry(1.72, 0.48, 2.0);
  const carStripeGeo = new THREE.BoxGeometry(4.1, 0.08, 0.42);
  const carSpoilerGeo = new THREE.BoxGeometry(0.45, 0.18, 2.08);
  const carLampGeo = new THREE.BoxGeometry(0.14, 0.24, 0.42);
  const carTireGeo = new THREE.CylinderGeometry(0.52, 0.52, 0.38, 12);
  carTireGeo.rotateX(Math.PI / 2);
  const carRimGeo = new THREE.CylinderGeometry(0.28, 0.28, 0.41, 8);
  carRimGeo.rotateX(Math.PI / 2);
  const carShadowGeo = new THREE.PlaneGeometry(6.4, 3.6);
  carShadowGeo.rotateX(-Math.PI / 2);

  // CNG geometries
  const cngBaseGeo = new THREE.BoxGeometry(2.95, 0.84, 1.62);
  const cngCageGeo = new THREE.BoxGeometry(2.05, 0.56, 1.56);
  const cngRoofGeo = new THREE.BoxGeometry(2.25, 0.72, 1.58);
  const cngTireGeo = new THREE.CylinderGeometry(0.36, 0.36, 0.26, 10);
  cngTireGeo.rotateX(Math.PI / 2);
  const cngRimGeo = new THREE.CylinderGeometry(0.18, 0.18, 0.29, 8);
  cngRimGeo.rotateX(Math.PI / 2);
  const cngShadowGeo = new THREE.PlaneGeometry(3.8, 2.5);
  cngShadowGeo.rotateX(-Math.PI / 2);

  disposables.push(
    shadowTex,
    shadowMat,
    chassisMat,
    glassMat,
    tireMat,
    rimMat,
    headlightMat,
    coneMat,
    coneGeo,
    hullGeo,
    carChassisGeo,
    carGlassGeo,
    carStripeGeo,
    carSpoilerGeo,
    carLampGeo,
    carTireGeo,
    carRimGeo,
    carShadowGeo,
    cngBaseGeo,
    cngCageGeo,
    cngRoofGeo,
    cngTireGeo,
    cngRimGeo,
    cngShadowGeo
  );

  const vehicles: ParkedFleetVehicle[] = [];

  for (let i = 0; i < FLEET_SPECS.length; i++) {
    const spec = FLEET_SPECS[i];
    const bodyMat = new THREE.MeshStandardMaterial({
      color: spec.bodyHex,
      roughness: spec.kind === 'cng' ? 0.42 : 0.26,
      metalness: spec.kind === 'cng' ? 0.18 : 0.48,
    });
    const accentMat = new THREE.MeshStandardMaterial({
      color: spec.accentHex,
      roughness: 0.35,
      metalness: 0.25,
    });
    const tailLightMat = new THREE.MeshStandardMaterial({
      color: 0xdc2626,
      emissive: 0x991b1b,
      emissiveIntensity: 0.45,
      roughness: 0.3,
    });
    disposables.push(bodyMat, accentMat, tailLightMat);

    const group = new THREE.Group();
    const frontWheelHubs: THREE.Group[] = [];
    const wheelMeshes: THREE.Group[] = [];
    const headlightCones = new THREE.Group();

    if (spec.kind === 'cng') {
      const sh = new THREE.Mesh(cngShadowGeo, shadowMat);
      sh.position.y = 0.13;
      const base = new THREE.Mesh(cngBaseGeo, bodyMat);
      base.position.set(0, 0.72, 0);
      base.castShadow = shadowsEnabled;
      const cage = new THREE.Mesh(cngCageGeo, glassMat);
      cage.position.set(-0.22, 1.32, 0);
      const roof = new THREE.Mesh(cngRoofGeo, accentMat);
      roof.position.set(-0.2, 1.76, 0);
      roof.castShadow = shadowsEnabled;
      const hl = new THREE.Mesh(carLampGeo, headlightMat);
      hl.position.set(1.5, 0.84, 0);
      const tlL = new THREE.Mesh(carLampGeo, tailLightMat);
      tlL.scale.set(0.6, 0.7, 0.65);
      tlL.position.set(-1.5, 0.8, -0.52);
      const tlR = tlL.clone();
      tlR.position.z = 0.52;
      group.add(sh, base, cage, roof, hl, tlL, tlR);

      const cone = new THREE.Mesh(coneGeo, coneMat);
      cone.position.set(1.5, 0.68, 0);
      cone.scale.set(1, 0.32, 0.8);
      headlightCones.add(cone);

      const wPos: Array<[number, number, boolean]> = [
        [1.12, 0, true],
        [-1.02, -0.82, false],
        [-1.02, 0.82, false],
      ];
      for (const [wx, wz, isFront] of wPos) {
        const hub = new THREE.Group();
        hub.position.set(wx, 0.36, wz);
        const w = new THREE.Group();
        w.add(
          new THREE.Mesh(cngTireGeo, tireMat),
          new THREE.Mesh(cngRimGeo, rimMat)
        );
        hub.add(w);
        group.add(hub);
        wheelMeshes.push(w);
        if (isFront) frontWheelHubs.push(hub);
      }
    } else {
      const sh = new THREE.Mesh(carShadowGeo, shadowMat);
      sh.position.y = 0.13;
      const chassis = new THREE.Mesh(carChassisGeo, chassisMat);
      chassis.position.set(0, 0.55, 0);
      chassis.castShadow = shadowsEnabled;
      const hull = new THREE.Mesh(hullGeo, bodyMat);
      hull.position.set(0, 0.62, 0);
      hull.castShadow = shadowsEnabled;
      const glass = new THREE.Mesh(carGlassGeo, glassMat);
      glass.position.set(-0.28, 1.56, 0);
      const stripe = new THREE.Mesh(carStripeGeo, accentMat);
      stripe.position.set(0.05, 1.97, 0);
      group.add(sh, chassis, hull, glass, stripe);

      if (spec.kind === 'racer' || spec.kind === 'coupe') {
        const spoiler = new THREE.Mesh(carSpoilerGeo, accentMat);
        spoiler.position.set(-2.22, 1.58, 0);
        group.add(spoiler);
      }

      const hlL = new THREE.Mesh(carLampGeo, headlightMat);
      hlL.position.set(2.44, 0.96, -0.7);
      const hlR = hlL.clone();
      hlR.position.z = 0.7;
      const tlL = new THREE.Mesh(carLampGeo, tailLightMat);
      tlL.position.set(-2.44, 0.98, -0.7);
      const tlR = tlL.clone();
      tlR.position.z = 0.7;
      group.add(hlL, hlR, tlL, tlR);

      const coneL = new THREE.Mesh(coneGeo, coneMat);
      coneL.position.set(2.48, 0.65, -0.7);
      coneL.scale.set(1, 0.32, 1);
      const coneR = coneL.clone();
      coneR.position.z = 0.7;
      headlightCones.add(coneL, coneR);

      const wPos: Array<[number, number, boolean]> = [
        [1.5, -1.14, true],
        [1.5, 1.14, true],
        [-1.5, -1.14, false],
        [-1.5, 1.14, false],
      ];
      for (const [wx, wz, isFront] of wPos) {
        const hub = new THREE.Group();
        hub.position.set(wx, 0.52, wz);
        const w = new THREE.Group();
        w.add(
          new THREE.Mesh(carTireGeo, tireMat),
          new THREE.Mesh(carRimGeo, rimMat)
        );
        hub.add(w);
        group.add(hub);
        wheelMeshes.push(w);
        if (isFront) frontWheelHubs.push(hub);
      }
    }

    headlightCones.visible = false;
    group.add(headlightCones);

    const safe = findSafeSpawnPointXZ(
      world,
      world.spawnPoint.x + spec.offsetX,
      world.spawnPoint.z + spec.offsetZ,
      spec.radius + 0.6
    );
    const heading = (i * 1.15) % (Math.PI * 2);
    group.rotation.order = 'YXZ';
    group.position.set(safe.x, 0, safe.z);
    group.rotation.y = -heading;
    root.add(group);

    vehicles.push({
      id: i,
      kind: spec.kind,
      label: spec.label,
      x: safe.x,
      z: safe.z,
      heading,
      steerAngle: 0,
      wheelSpin: 0,
      maxSpeed: spec.maxSpeed,
      boostSpeed: spec.boostSpeed,
      accel: spec.accel,
      turnRate: spec.turnRate,
      radius: spec.radius,
      halfL: spec.halfL,
      halfW: spec.halfW,
      wheelbase: spec.wheelbase,
      mass:
        spec.kind === 'land_cruiser'
          ? 2.85
          : spec.kind === 'cng'
            ? 0.72
            : spec.kind === 'racer'
              ? 1.55
              : 1.65,
      group,
      frontWheelHubs,
      wheelMeshes,
      headlightCones,
      tailLightMat,
      radarColor: spec.radarColor,
    });
  }

  // Ensure initial theme lights applied
  void theme;
  return { root, vehicles, disposables };
}

export function attachGlbToFleetVehicle(
  rig: DrivableFleetRig | null,
  templates: VehicleGlbTemplates
): boolean {
  if (!rig) return false;
  const tpl = templates.models.land_cruiser_black;
  if (!tpl) return false;
  const v = rig.vehicles.find((veh) => veh.kind === 'land_cruiser');
  if (!v || v.glbAttached) return false;

  // Replace procedural shell with pure black Land Cruiser GLB + straightened live-steering wheels
  while (v.group.children.length > 0) {
    v.group.remove(v.group.children[0]);
  }
  const rigged = instantiateVehicleWithWheels(tpl, 'land_cruiser_black');
  v.group.add(rigged.root);
  v.group.rotation.order = 'YXZ';
  v.frontWheelHubs = rigged.frontWheelHubs;
  v.wheelMeshes = rigged.wheelMeshes;
  v.headlightCones = new THREE.Group();
  v.headlightCones.visible = false;
  v.glbAttached = true;
  return true;
}

function getAdoptedVehicleSpec(car: AmbientCar): {
  kind: VehicleKind;
  label: string;
  maxSpeed: number;
  boostSpeed: number;
  accel: number;
  turnRate: number;
  wheelbase: number;
  mass: number;
} {
  switch (car.kind) {
    case 'vip_lc':
      return {
        kind: 'vip_lc',
        label: 'VIP Toyota Land Cruiser',
        maxSpeed: 38.9, // 140 km/h
        boostSpeed: 50.0, // 180 km/h real top
        accel: 5.8,
        turnRate: 2.3,
        wheelbase: 2.85,
        mass: 3.1,
      };
    case 'vip_patrol':
      return {
        kind: 'vip_patrol',
        label: 'VIP Nissan Patrol Nismo',
        maxSpeed: 40.3, // 145 km/h
        boostSpeed: 55.6, // 200 km/h real top
        accel: 7.2,
        turnRate: 2.35,
        wheelbase: 3.07,
        mass: 2.9,
      };
    case 'patrol':
      return {
        kind: 'patrol',
        label: 'Nissan Patrol Nismo',
        maxSpeed: 40.3, // 145 km/h
        boostSpeed: 55.6, // 200 km/h real top
        accel: 7.2,
        turnRate: 2.35,
        wheelbase: 3.07,
        mass: 2.75,
      };
    case 'police':
      return {
        kind: 'police',
        label: car.isVipConvoy ? 'DMP Police Escort' : 'DMP Police Pickup',
        maxSpeed: 36.1, // 130 km/h cruise
        boostSpeed: 44.4, // 160 km/h realistic pickup top speed
        accel: 5.4,
        turnRate: 2.25,
        wheelbase: 3.0,
        mass: 2.85,
      };
    case 'bd_police':
      return {
        kind: 'bd_police',
        label: 'BD Police L200',
        maxSpeed: 37.5, // 135 km/h cruise
        boostSpeed: 48.6, // 175 km/h realistic Mitsubishi L200 top speed
        accel: 6.0,
        turnRate: 2.32,
        wheelbase: 3.0,
        mass: 2.65,
      };
    case 'ambulance':
      return {
        kind: 'ambulance',
        label: 'Toyota Hiace Ambulance',
        maxSpeed: 33.3, // 120 km/h
        boostSpeed: 40.3, // 145 km/h real top
        accel: 4.2,
        turnRate: 2.15,
        wheelbase: 2.75,
        mass: 2.45,
      };
    case 'hiace':
      return {
        kind: 'hiace',
        label: 'Toyota Hiace',
        maxSpeed: 30.6, // 110 km/h
        boostSpeed: 37.5, // 135 km/h real top
        accel: 3.6,
        turnRate: 2.15,
        wheelbase: 2.57,
        mass: 2.2,
      };
    case 'townace':
      return {
        kind: 'townace',
        label: 'Toyota Townace',
        maxSpeed: 27.8, // 100 km/h
        boostSpeed: 33.3, // 120 km/h real top
        accel: 3.2,
        turnRate: 2.25,
        wheelbase: 2.28,
        mass: 1.9,
      };
    case 'cng':
      return {
        kind: 'cng',
        label: 'CNG',
        maxSpeed: 13.9,
        boostSpeed: 16.7,
        accel: 2.6,
        turnRate: 3.1,
        wheelbase: 1.85,
        mass: 0.72,
      };
    case 'cab':
      return {
        kind: 'cab',
        label: 'Cab',
        maxSpeed: 31.9,
        boostSpeed: 38.9,
        accel: 4.6,
        turnRate: 2.4,
        wheelbase: 2.55,
        mass: 1.55,
      };
    default:
      return {
        kind: 'coupe',
        label: 'Car',
        maxSpeed: 33.3,
        boostSpeed: 41.7,
        accel: 5.0,
        turnRate: 2.45,
        wheelbase: 2.55,
        mass: 1.55,
      };
  }
}

/**
 * Seamlessly transfers a live street NPC (or VIP escort) vehicle mesh and its
 * wheel hubs into the player's drivable fleet so any car on Mirpur streets can be driven!
 */
export function adoptTrafficCarIntoFleet(
  rig: DrivableFleetRig,
  car: AmbientCar,
  nextId: number
): ParkedFleetVehicle {
  const spec = getAdoptedVehicleSpec(car);
  car.mesh.visible = true;
  car.mesh.rotation.order = 'YXZ';
  car.mesh.position.set(car.visX, 0.08, car.visZ);
  car.mesh.rotation.y = -car.visHeading;
  car.mesh.rotation.x = 0;
  car.mesh.rotation.z = 0;
  rig.root.add(car.mesh);

  const dummyTailMat = new THREE.MeshStandardMaterial({
    color: 0xdc2626,
    emissive: 0x991b1b,
    emissiveIntensity: 0.45,
    roughness: 0.3,
  });
  rig.disposables.push(dummyTailMat);

  const adopted: ParkedFleetVehicle = {
    id: nextId,
    kind: spec.kind,
    label: spec.label,
    x: car.visX,
    z: car.visZ,
    heading: car.visHeading,
    steerAngle: 0,
    wheelSpin: car.wheelSpin ?? 0,
    maxSpeed: spec.maxSpeed,
    boostSpeed: spec.boostSpeed,
    accel: spec.accel,
    turnRate: spec.turnRate,
    radius: car.radius,
    halfL: car.halfL,
    halfW: car.halfW,
    wheelbase: spec.wheelbase,
    mass: spec.mass,
    group: car.mesh,
    frontWheelHubs: car.frontWheelHubs ?? [],
    wheelMeshes: car.wheelMeshes ?? [],
    headlightCones: new THREE.Group(),
    tailLightMat: dummyTailMat,
    radarColor: car.radarColor,
    glbAttached: car.glbAttached,
    bodyRoll: 0,
    bodyPitch: 0,
  };
  rig.vehicles.push(adopted);
  return adopted;
}

export function syncDrivableFleet(
  rig: DrivableFleetRig,
  activeVehicleId: number | null,
  braking: boolean,
  theme: CityTheme,
  activeRoll = 0,
  activePitch = 0,
  dt = 0.016
): void {
  const tiltBlend = Math.min(1, dt * 8.5);
  for (let i = 0; i < rig.vehicles.length; i++) {
    const v = rig.vehicles[i];
    const isActive = v.id === activeVehicleId;
    v.group.rotation.order = 'YXZ';
    v.group.position.set(v.x, v.glbAttached ? 0.084 : 0, v.z);
    v.group.rotation.y = -v.heading;

    const targetRoll = isActive ? activeRoll : 0;
    const targetPitch = isActive ? activePitch : 0;
    v.bodyRoll = (v.bodyRoll ?? 0) + (targetRoll - (v.bodyRoll ?? 0)) * tiltBlend;
    v.bodyPitch = (v.bodyPitch ?? 0) + (targetPitch - (v.bodyPitch ?? 0)) * tiltBlend;
    v.group.rotation.x = v.bodyRoll;
    v.group.rotation.z = v.bodyPitch;

    // Live steering & wheel spin works on BOTH procedural cars AND straightened GLB Land Cruisers!
    for (let h = 0; h < v.frontWheelHubs.length; h++) {
      v.frontWheelHubs[h].rotation.y = -v.steerAngle * 0.58;
    }
    for (let w = 0; w < v.wheelMeshes.length; w++) {
      v.wheelMeshes[w].rotation.z = -v.wheelSpin;
    }

    if (!v.glbAttached) {
      v.headlightCones.visible = theme.headlightsOn && isActive;
      v.tailLightMat.emissiveIntensity =
        isActive && braking ? 2.5 : isActive ? 1.0 : 0.3;
    }
  }
}

export function disposeDrivableFleet(rig: DrivableFleetRig): void {
  for (const d of rig.disposables) d.dispose();
}
