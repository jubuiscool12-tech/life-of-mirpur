import * as THREE from 'three';
import type { RoadData, ZoneWorldData } from '../types/world';
import {
  instantiateVehicleWithWheels,
  type VehicleGlbKey,
  type VehicleGlbTemplates,
} from './vehicleGlbLoader';

export type TrafficKind =
  | 'cng'
  | 'bus'
  | 'cab'
  | 'sedan'
  | 'hiace'
  | 'townace'
  | 'ambulance'
  | 'patrol'
  | 'police'
  | 'bd_police'
  | 'vip_patrol'
  | 'vip_lc';

interface RoadBranch {
  road: RoadData;
  segIdx: number;
  dir: 1 | -1;
  t: number;
  heading: number;
}

interface RoadGraph {
  /** Fast spatial lookup: key "roadId:ptIdx" -> outgoing branches at that junction */
  junctions: Map<string, RoadBranch[]>;
  /** Widest intersecting road width at "roadId:ptIdx" for accurate stop-line sizing */
  junctionWidth: Map<string, number>;
}

interface ActiveTurnCurve {
  p0x: number;
  p0z: number;
  p1x: number;
  p1z: number;
  p2x: number;
  p2z: number;
  dist: number;
  arcLen: number;
  targetRoad: RoadData;
  targetSegIdx: number;
  targetDir: 1 | -1;
  targetT: number;
  targetLaneFrac: number;
  isRightTurn: boolean;
  isUTurn: boolean;
}

interface TrailSample {
  x: number;
  z: number;
  heading: number;
  dist: number;
}

export interface AmbientCar {
  mesh: THREE.Group;
  kind: TrafficKind;
  road: RoadData;
  segIdx: number;
  t: number;
  dir: 1 | -1;
  baseSpeed: number;
  speed: number;
  x: number;
  z: number;
  visX: number;
  visZ: number;
  heading: number;
  visHeading: number;
  radius: number;
  halfL: number;
  halfW: number;
  mass: number;
  radarColor: string;
  laneFrac: number;
  // Realistic crash / stop / brake / hazard state
  offsetX: number;
  offsetZ: number;
  knockVx: number;
  knockVz: number;
  hitYawOffset: number;
  hitYawVel: number;
  stoppedTimer: number;
  hazardTimer: number;
  hornCooldown: number;
  hitCount: number;
  damage: number;
  isBraking: boolean;
  isStopped: boolean;
  brakeMat: THREE.MeshBasicMaterial;
  smokeTimer: number;
  junctionCooldown: number;
  turn?: ActiveTurnCurve;
  // VIP escort convoy metadata & optional roof/grille strobes
  isVipConvoy: boolean;
  convoyRole?: 'lead' | 'frontEscort' | 'vip' | 'rear';
  strobeRedMat?: THREE.MeshBasicMaterial;
  strobeBlueMat?: THREE.MeshBasicMaterial;
  ledBlueNode?: THREE.Object3D;
  ledRedNode?: THREE.Object3D;
  glbAttached?: boolean;
  frontWheelHubs?: THREE.Group[];
  wheelMeshes?: THREE.Group[];
  wheelSpin?: number;
  steerAngle?: number;
  // Pre-junction planning & deadlock-breaker state
  pendingNodeKey?: string;
  pendingBranch?: RoadBranch | null;
  pendingIsSharpBend?: boolean;
  pendingStopDist?: number;
  pendingCrossWidth?: number;
  intersectionStuckTimer?: number;
  waitTimer?: number;
}

export interface VipConvoyState {
  leadCar: AmbientCar;
  frontEscortCar: AmbientCar;
  vipCar: AmbientCar;
  rearCar: AmbientCar;
  /** Recorded breadcrumb path driven by the lead DMP Police Pickup for seamless cornering */
  trail: TrailSample[];
  totalDist: number;
}

export interface AmbientTrafficRig {
  root: THREE.Group;
  cars: AmbientCar[];
  roads: RoadData[];
  inCitySegs: Array<{ road: RoadData; segIdx: number; mx: number; mz: number }>;
  isSegInCity: (road: RoadData, segIdx: number) => boolean;
  convoy: VipConvoyState | null;
  graph: RoadGraph;
  headlightMat: THREE.MeshBasicMaterial;
  disposables: Array<{ dispose: () => void }>;
}

export interface TrafficHitEvent {
  shouldHonk: boolean;
  isCng: boolean;
  impactSpeed: number;
  contactX: number;
  contactZ: number;
}

const SEDAN_COLORS = [
  0xf1f5f9, // pearl white
  0xdc2626, // crimson
  0x2563eb, // royal blue
  0x0f766e, // teal
  0x475569, // metallic slate
  0x7c3aed, // deep violet
];

const BUS_COLORS = [
  0xdc2626, // Dhaka red city bus
  0x1d4ed8, // Dhaka blue metro bus
  0x047857, // Dhaka green bus
];

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function sampleTrailAtDist(
  trail: TrailSample[],
  targetDist: number
): { x: number; z: number; heading: number } | null {
  if (trail.length === 0) return null;
  if (targetDist <= trail[0].dist) return trail[0];
  const last = trail[trail.length - 1];
  if (targetDist >= last.dist) return last;

  for (let i = trail.length - 1; i > 0; i--) {
    const b = trail[i];
    const a = trail[i - 1];
    if (targetDist >= a.dist && targetDist <= b.dist) {
      const span = b.dist - a.dist || 1;
      const f = (targetDist - a.dist) / span;
      return {
        x: a.x + (b.x - a.x) * f,
        z: a.z + (b.z - a.z) * f,
        heading: wrapAngle(a.heading + wrapAngle(b.heading - a.heading) * f),
      };
    }
  }
  return trail[0];
}

/**
 * Builds a fast spatial lookup of populated city areas from real buildings so
 * NPC cars & pedestrians NEVER gather on empty outer highway tails outside Mirpur.
 */
function buildCityOccupancy(world: ZoneWorldData): {
  isPointInCity: (x: number, z: number) => boolean;
  isSegInCity: (road: RoadData, segIdx: number) => boolean;
} {
  const CELL = 52;
  const cells = new Set<string>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < world.buildings.length; i++) {
    const c = world.buildings[i].centroid;
    if (c.x < minX) minX = c.x;
    if (c.x > maxX) maxX = c.x;
    if (c.z < minZ) minZ = c.z;
    if (c.z > maxZ) maxZ = c.z;
    cells.add(`${Math.floor(c.x / CELL)},${Math.floor(c.z / CELL)}`);
  }

  const isPointInCity = (x: number, z: number): boolean => {
    if (cells.size === 0) return true;
    if (x < minX - 18 || x > maxX + 18 || z < minZ - 18 || z > maxZ + 18) {
      return false;
    }
    const gx = Math.floor(x / CELL);
    const gz = Math.floor(z / CELL);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (cells.has(`${gx + dx},${gz + dz}`)) return true;
      }
    }
    return false;
  };

  const isSegInCity = (road: RoadData, segIdx: number): boolean => {
    const pts = road.points;
    if (segIdx < 0 || segIdx >= pts.length - 1) return false;
    const a = pts[segIdx];
    const b = pts[segIdx + 1];
    return isPointInCity((a.x + b.x) * 0.5, (a.z + b.z) * 0.5);
  };

  return { isPointInCity, isSegInCity };
}

/**
 * Bangladesh Left-Hand Traffic (LHT):
 * In XZ plane (+X East, +Z South), forward (fx, fz) has its LEFT perpendicular at (fz, -fx).
 */
function getLeftLaneNormal(
  sx: number,
  sz: number,
  sLen: number,
  dir: 1 | -1
): { nx: number; nz: number } {
  const fx = (sx / sLen) * dir;
  const fz = (sz / sLen) * dir;
  return { nx: fz, nz: -fx };
}

function getRoadLaneOffset(road: RoadData, laneFrac: number): number {
  return road.kind === 'main'
    ? road.width * Math.max(0.24, Math.min(0.37, laneFrac))
    : road.width * 0.24;
}

function evalBezierPoint(
  turn: ActiveTurnCurve,
  u: number
): { x: number; z: number; tx: number; tz: number } {
  const clamped = u < 0 ? 0 : u > 1 ? 1 : u;
  const inv = 1 - clamped;
  const x =
    inv * inv * turn.p0x + 2 * inv * clamped * turn.p1x + clamped * clamped * turn.p2x;
  const z =
    inv * inv * turn.p0z + 2 * inv * clamped * turn.p1z + clamped * clamped * turn.p2z;
  const tx = 2 * inv * (turn.p1x - turn.p0x) + 2 * clamped * (turn.p2x - turn.p1x);
  const tz = 2 * inv * (turn.p1z - turn.p0z) + 2 * clamped * (turn.p2z - turn.p1z);
  return { x, z, tx, tz };
}

function buildSmoothTurnCurve(
  startX: number,
  startZ: number,
  startHeading: number,
  startRoadWidth: number,
  targetRoad: RoadData,
  targetSegIdx: number,
  targetDir: 1 | -1,
  targetStartT: number,
  targetLaneFrac: number
): ActiveTurnCurve {
  const pts = targetRoad.points;
  const safeSeg = Math.max(0, Math.min(pts.length - 2, targetSegIdx));
  const a = pts[safeSeg];
  const b = pts[safeSeg + 1];
  const sx = b.x - a.x;
  const sz = b.z - a.z;
  const segLen = Math.hypot(sx, sz) || 1;
  const f1x = (sx / segLen) * targetDir;
  const f1z = (sz / segLen) * targetDir;
  const targetHeading = Math.atan2(f1z, f1x);

  const f0x = Math.cos(startHeading);
  const f0z = Math.sin(startHeading);

  // Advance exit point past intersection so LHT turns finish cleanly inside the target LEFT lane
  const clearDist = Math.min(
    segLen * 0.56,
    Math.max(5.5, (startRoadWidth + targetRoad.width) * 0.44)
  );
  const rawExitT = targetStartT + (targetDir * clearDist) / segLen;
  const targetT = Math.max(0.06, Math.min(0.94, rawExitT));

  const { nx, nz } = getLeftLaneNormal(sx, sz, segLen, targetDir);
  const safeLaneFrac = targetRoad.kind === 'main' ? Math.max(0.26, targetLaneFrac) : 0.24;
  const laneOff = getRoadLaneOffset(targetRoad, safeLaneFrac);
  const p2x = a.x + sx * targetT + nx * laneOff;
  const p2z = a.z + sz * targetT + nz * laneOff;

  const turnAngle = wrapAngle(targetHeading - startHeading);
  const isRightTurn = turnAngle > 0.32;

  let p1x = (startX + p2x) * 0.5;
  let p1z = (startZ + p2z) * 0.5;

  // Ray intersection P0 + a*f0 = P2 - b*f1 creates exact tangent-aligned LHT corner arcs:
  // - Left turns hug the near left curb
  // - Right turns drive forward into the box center first, then swing straight into the target LEFT lane
  const det = f1x * f0z - f0x * f1z;
  const dx = p2x - startX;
  const dz = p2z - startZ;
  let usedIntersection = false;
  if (Math.abs(det) > 0.14) {
    const alpha = (f1x * dz - f1z * dx) / det;
    const beta = (f0x * dz - f0z * dx) / det;
    if (alpha > 0.5 && alpha < 30 && beta > 0.5 && beta < 30) {
      p1x = startX + f0x * alpha;
      p1z = startZ + f0z * alpha;
      usedIntersection = true;
    }
  }
  if (!usedIntersection) {
    const chord = Math.hypot(dx, dz);
    const ctrlPull = Math.max(
      isRightTurn ? 4.8 : 2.6,
      Math.min(13.0, chord * (isRightTurn ? 0.54 : 0.4))
    );
    // Project forward along start heading first on right turns so we don't cut across the oncoming corner
    p1x = isRightTurn ? startX + f0x * ctrlPull : 0.5 * (startX + f0x * ctrlPull + (p2x - f1x * ctrlPull));
    p1z = isRightTurn ? startZ + f0z * ctrlPull : 0.5 * (startZ + f0z * ctrlPull + (p2z - f1z * ctrlPull));
  }

  let arcLen = 0;
  let prevX = startX;
  let prevZ = startZ;
  for (let s = 1; s <= 12; s++) {
    const u = s / 12;
    const inv = 1 - u;
    const cx = inv * inv * startX + 2 * inv * u * p1x + u * u * p2x;
    const cz = inv * inv * startZ + 2 * inv * u * p1z + u * u * p2z;
    arcLen += Math.hypot(cx - prevX, cz - prevZ);
    prevX = cx;
    prevZ = cz;
  }

  return {
    p0x: startX,
    p0z: startZ,
    p1x,
    p1z,
    p2x,
    p2z,
    dist: 0,
    arcLen: Math.max(2.5, arcLen),
    targetRoad,
    targetSegIdx: safeSeg,
    targetDir,
    targetT,
    targetLaneFrac: safeLaneFrac,
    isRightTurn,
    isUTurn: false,
  };
}

function buildSmoothUTurnCurve(
  car: AmbientCar,
  road: RoadData,
  segIdx: number,
  nextDir: 1 | -1
): ActiveTurnCurve {
  const pts = road.points;
  const a = pts[segIdx];
  const b = pts[segIdx + 1];
  const sx = b.x - a.x;
  const sz = b.z - a.z;
  const segLen = Math.hypot(sx, sz) || 1;
  const pullback = Math.min(0.28, 3.8 / segLen);
  const targetT = nextDir > 0 ? Math.min(0.85, pullback) : Math.max(0.15, 1 - pullback);
  const laneFrac = road.kind === 'main' ? car.laneFrac : 0.2;
  const laneOff = getRoadLaneOffset(road, laneFrac);
  const { nx, nz } = getLeftLaneNormal(sx, sz, segLen, nextDir);

  const p2x = a.x + sx * targetT + nx * laneOff;
  const p2z = a.z + sz * targetT + nz * laneOff;

  const f0x = Math.cos(car.heading);
  const f0z = Math.sin(car.heading);
  // Sweep out slightly forward (6.5m) toward centerline/opposite curb for a realistic U-turn loop
  const sweep = Math.min(8.5, Math.max(4.8, road.width * 0.55));
  const p1x = (car.x + p2x) * 0.5 + f0x * sweep;
  const p1z = (car.z + p2z) * 0.5 + f0z * sweep;

  let arcLen = 0;
  let prevX = car.x;
  let prevZ = car.z;
  for (let s = 1; s <= 10; s++) {
    const u = s / 10;
    const inv = 1 - u;
    const cx = inv * inv * car.x + 2 * inv * u * p1x + u * u * p2x;
    const cz = inv * inv * car.z + 2 * inv * u * p1z + u * u * p2z;
    arcLen += Math.hypot(cx - prevX, cz - prevZ);
    prevX = cx;
    prevZ = cz;
  }

  return {
    p0x: car.x,
    p0z: car.z,
    p1x,
    p1z,
    p2x,
    p2z,
    dist: 0,
    arcLen: Math.max(4.5, arcLen),
    targetRoad: road,
    targetSegIdx: segIdx,
    targetDir: nextDir,
    targetT,
    targetLaneFrac: laneFrac,
    isRightTurn: true,
    isUTurn: true,
  };
}

/**
 * Builds a connected road junction graph across Mirpur (both vertex-to-vertex AND
 * T-junction endpoint-to-segment matches) so NPC vehicles turn naturally without dead-end jumps.
 */
function buildRoadGraph(roads: RoadData[]): RoadGraph {
  const CELL = 16;
  const SNAP_RADIUS = 6.5;
  const SNAP_SQ = SNAP_RADIUS * SNAP_RADIUS;

  interface NodeRef {
    road: RoadData;
    ptIdx: number;
    x: number;
    z: number;
  }

  const grid = new Map<string, NodeRef[]>();
  const allNodes: NodeRef[] = [];

  for (let i = 0; i < roads.length; i++) {
    const r = roads[i];
    if (r.points.length < 2) continue;
    for (let p = 0; p < r.points.length; p++) {
      const pt = r.points[p];
      const ref: NodeRef = { road: r, ptIdx: p, x: pt.x, z: pt.z };
      allNodes.push(ref);
      const gx = Math.floor(pt.x / CELL);
      const gz = Math.floor(pt.z / CELL);
      const key = `${gx},${gz}`;
      let list = grid.get(key);
      if (!list) {
        list = [];
        grid.set(key, list);
      }
      list.push(ref);
    }
  }

  const junctions = new Map<string, RoadBranch[]>();
  const junctionWidth = new Map<string, number>();

  for (let i = 0; i < allNodes.length; i++) {
    const n = allNodes[i];
    const gx = Math.floor(n.x / CELL);
    const gz = Math.floor(n.z / CELL);
    const branches: RoadBranch[] = [];
    const seenRoadSeg = new Set<string>();
    let maxCrossW = n.road.width;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = grid.get(`${gx + dx},${gz + dz}`);
        if (!bucket) continue;
        for (let j = 0; j < bucket.length; j++) {
          const other = bucket[j];
          if (other.road.id === n.road.id) continue;
          const ddx = other.x - n.x;
          const ddz = other.z - n.z;
          if (ddx * ddx + ddz * ddz > SNAP_SQ) continue;
          if (other.road.width > maxCrossW) maxCrossW = other.road.width;

          const pts = other.road.points;
          if (other.ptIdx < pts.length - 1) {
            const p0 = pts[other.ptIdx];
            const p1 = pts[other.ptIdx + 1];
            const bKey = `${other.road.id}:${other.ptIdx}:1`;
            if (!seenRoadSeg.has(bKey)) {
              seenRoadSeg.add(bKey);
              branches.push({
                road: other.road,
                segIdx: other.ptIdx,
                dir: 1,
                t: 0.02,
                heading: Math.atan2(p1.z - p0.z, p1.x - p0.x),
              });
            }
          }
          if (other.ptIdx > 0) {
            const p0 = pts[other.ptIdx];
            const p1 = pts[other.ptIdx - 1];
            const bKey = `${other.road.id}:${other.ptIdx - 1}:-1`;
            if (!seenRoadSeg.has(bKey)) {
              seenRoadSeg.add(bKey);
              branches.push({
                road: other.road,
                segIdx: other.ptIdx - 1,
                dir: -1,
                t: 0.98,
                heading: Math.atan2(p1.z - p0.z, p1.x - p0.x),
              });
            }
          }
        }
      }
    }

    // Also detect T-junctions where a road vertex ends against the interior of another road's segment
    if (n.ptIdx === 0 || n.ptIdx === n.road.points.length - 1) {
      for (let rIdx = 0; rIdx < roads.length; rIdx++) {
        const otherRoad = roads[rIdx];
        if (otherRoad.id === n.road.id) continue;
        if (
          n.x < otherRoad.minX - SNAP_RADIUS ||
          n.x > otherRoad.maxX + SNAP_RADIUS ||
          n.z < otherRoad.minZ - SNAP_RADIUS ||
          n.z > otherRoad.maxZ + SNAP_RADIUS
        ) {
          continue;
        }
        const pts = otherRoad.points;
        for (let s = 0; s < pts.length - 1; s++) {
          const p0 = pts[s];
          const p1 = pts[s + 1];
          const sx = p1.x - p0.x;
          const sz = p1.z - p0.z;
          const lenSq = sx * sx + sz * sz;
          if (lenSq < 1) continue;
          const tProj = Math.max(0.03, Math.min(0.97, ((n.x - p0.x) * sx + (n.z - p0.z) * sz) / lenSq));
          const px = p0.x + sx * tProj;
          const pz = p0.z + sz * tProj;
          const dSq = (px - n.x) ** 2 + (pz - n.z) ** 2;
          if (dSq > SNAP_SQ) continue;
          if (otherRoad.width > maxCrossW) maxCrossW = otherRoad.width;

          const bKeyFwd = `${otherRoad.id}:${s}:1`;
          if (!seenRoadSeg.has(bKeyFwd)) {
            seenRoadSeg.add(bKeyFwd);
            branches.push({
              road: otherRoad,
              segIdx: s,
              dir: 1,
              t: tProj,
              heading: Math.atan2(sz, sx),
            });
          }
          const bKeyRev = `${otherRoad.id}:${s}:-1`;
          if (!seenRoadSeg.has(bKeyRev)) {
            seenRoadSeg.add(bKeyRev);
            branches.push({
              road: otherRoad,
              segIdx: s,
              dir: -1,
              t: tProj,
              heading: Math.atan2(-sz, -sx),
            });
          }
        }
      }
    }

    if (branches.length > 0) {
      const key = `${n.road.id}:${n.ptIdx}`;
      junctions.set(key, branches);
      junctionWidth.set(key, maxCrossW);
    }
  }

  return { junctions, junctionWidth };
}

function pickNextBranch(
  car: AmbientCar,
  graph: RoadGraph,
  ptIdx: number,
  isEndOfRoad: boolean,
  isSegInCity: (road: RoadData, segIdx: number) => boolean
): RoadBranch | null {
  const candidates = graph.junctions.get(`${car.road.id}:${ptIdx}`);
  if (!candidates || candidates.length === 0) return null;

  if (!isEndOfRoad) {
    const turnProb =
      car.isVipConvoy ? 0.16 : car.kind === 'bus' ? 0.14 : 0.34;
    if (Math.random() > turnProb) return null;
  }

  const scored: Array<{ branch: RoadBranch; weight: number }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const b = candidates[i];
    if (b.road.id === car.road.id) continue;
    if (!isSegInCity(b.road, b.segIdx)) continue;
    const turnDiff = Math.abs(wrapAngle(b.heading - car.heading));
    if (turnDiff > Math.PI * 0.85 && candidates.length > 1) continue;
    let w = 1.0 + Math.max(0, 1.0 - turnDiff / Math.PI) * 1.4;
    if (b.road.kind === 'main') {
      w *= car.isVipConvoy ? 7.0 : car.kind === 'bus' ? 4.0 : 1.6;
    } else if (car.kind === 'bus' || car.isVipConvoy) {
      w *= 0.18;
    }
    scored.push({ branch: b, weight: w });
  }

  if (scored.length === 0) return null;

  let total = 0;
  for (const s of scored) total += s.weight;
  let roll = Math.random() * total;
  for (const s of scored) {
    roll -= s.weight;
    if (roll <= 0) return s.branch;
  }
  return scored[scored.length - 1].branch;
}

function glbKeyForKind(kind: TrafficKind): VehicleGlbKey | null {
  switch (kind) {
    case 'hiace':
      return 'hiace';
    case 'townace':
      return 'townace';
    case 'ambulance':
      return 'ambulance';
    case 'patrol':
      return 'patrol_default';
    case 'police':
      return 'police_pickup';
    case 'bd_police':
      return 'bd_police_l200';
    case 'vip_patrol':
      return 'patrol_black';
    case 'vip_lc':
      return 'land_cruiser_black';
    default:
      return null;
  }
}

export function createAmbientTraffic(
  world: ZoneWorldData,
  maxCars = 34
): AmbientTrafficRig {
  const root = new THREE.Group();
  const disposables: Array<{ dispose: () => void }> = [];

  const usableRoads = world.roads.filter((r) => r.points.length >= 2);
  const { isSegInCity } = buildCityOccupancy(world);
  const inCitySegs: Array<{ road: RoadData; segIdx: number; mx: number; mz: number }> = [];
  for (let i = 0; i < usableRoads.length; i++) {
    const r = usableRoads[i];
    for (let s = 0; s < r.points.length - 1; s++) {
      if (isSegInCity(r, s)) {
        const a = r.points[s];
        const b = r.points[s + 1];
        inCitySegs.push({
          road: r,
          segIdx: s,
          mx: (a.x + b.x) * 0.5,
          mz: (a.z + b.z) * 0.5,
        });
      }
    }
  }
  const graph = buildRoadGraph(usableRoads);

  const mainRoads = usableRoads.filter(
    (r) => r.kind === 'main' && r.points.some((_, s) => s < r.points.length - 1 && isSegInCity(r, s))
  );
  const laneRoads = usableRoads.filter(
    (r) => r.kind === 'lane' && r.points.some((_, s) => s < r.points.length - 1 && isSegInCity(r, s))
  );
  const spawnPool: RoadData[] = [];
  const maxLen = Math.max(mainRoads.length, laneRoads.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < mainRoads.length) spawnPool.push(mainRoads[i]);
    if (i < laneRoads.length) spawnPool.push(laneRoads[i]);
  }

  // Shared procedural fallback geometries & materials
  const sedanLowerGeo = new THREE.BoxGeometry(4.4, 0.72, 2.0);
  const sedanCabinGeo = new THREE.BoxGeometry(2.15, 0.62, 1.72);
  const sedanGlassGeo = new THREE.BoxGeometry(2.2, 0.36, 1.76);
  const suvLowerGeo = new THREE.BoxGeometry(5.2, 1.0, 2.25);
  const suvCabinGeo = new THREE.BoxGeometry(3.55, 0.85, 2.05);
  const vanBodyGeo = new THREE.BoxGeometry(4.85, 1.65, 2.05);
  const vanWinGeo = new THREE.BoxGeometry(4.2, 0.52, 2.1);
  const wheelGeo = new THREE.CylinderGeometry(0.44, 0.44, 0.3, 8);
  wheelGeo.rotateX(Math.PI / 2);

  // Iconic Dhaka CNG Auto-rickshaw geometries
  const cngBodyGeo = new THREE.BoxGeometry(2.75, 0.78, 1.48);
  const cngTopGeo = new THREE.BoxGeometry(2.1, 0.72, 1.42);
  const cngCageGeo = new THREE.BoxGeometry(1.9, 0.46, 1.46);
  const cngWheelGeo = new THREE.CylinderGeometry(0.32, 0.32, 0.22, 8);
  cngWheelGeo.rotateX(Math.PI / 2);

  // Iconic Dhaka City Bus geometries
  const busBodyGeo = new THREE.BoxGeometry(8.8, 2.45, 2.55);
  const busStripeGeo = new THREE.BoxGeometry(8.86, 0.38, 2.6);
  const busWinGeo = new THREE.BoxGeometry(8.2, 0.72, 2.62);
  const busWheelGeo = new THREE.CylinderGeometry(0.56, 0.56, 0.36, 8);
  busWheelGeo.rotateX(Math.PI / 2);

  const lampGeo = new THREE.BoxGeometry(0.16, 0.22, 0.34);
  const tailLampGeo = new THREE.BoxGeometry(0.14, 0.22, 0.4);
  const strobeGeo = new THREE.BoxGeometry(0.18, 0.14, 0.32);

  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    roughness: 0.2,
    metalness: 0.3,
  });
  const tireMat = new THREE.MeshStandardMaterial({
    color: 0x111827,
    roughness: 0.9,
  });
  const cngGreenMat = new THREE.MeshStandardMaterial({
    color: 0x15803d,
    roughness: 0.42,
    metalness: 0.22,
  });
  const cngYellowMat = new THREE.MeshStandardMaterial({
    color: 0xfacc15,
    roughness: 0.45,
  });
  const cabYellowMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b,
    roughness: 0.35,
    metalness: 0.3,
  });
  const vanWhiteMat = new THREE.MeshStandardMaterial({
    color: 0xf1f5f9,
    roughness: 0.36,
    metalness: 0.25,
  });
  const vanSilverMat = new THREE.MeshStandardMaterial({
    color: 0xcbd5e1,
    roughness: 0.35,
    metalness: 0.4,
  });
  const ambulanceRedMat = new THREE.MeshStandardMaterial({
    color: 0xdc2626,
    roughness: 0.4,
  });
  const vipBlackMat = new THREE.MeshStandardMaterial({
    color: 0x0d1016,
    roughness: 0.2,
    metalness: 0.62,
  });
  const headlightMat = new THREE.MeshBasicMaterial({ color: 0xfef9c3 });

  disposables.push(
    sedanLowerGeo,
    sedanCabinGeo,
    sedanGlassGeo,
    suvLowerGeo,
    suvCabinGeo,
    vanBodyGeo,
    vanWinGeo,
    wheelGeo,
    cngBodyGeo,
    cngTopGeo,
    cngCageGeo,
    cngWheelGeo,
    busBodyGeo,
    busStripeGeo,
    busWinGeo,
    busWheelGeo,
    lampGeo,
    tailLampGeo,
    strobeGeo,
    glassMat,
    tireMat,
    cngGreenMat,
    cngYellowMat,
    cabYellowMat,
    vanWhiteMat,
    vanSilverMat,
    ambulanceRedMat,
    vipBlackMat,
    headlightMat
  );

  const buildProceduralShell = (
    kind: TrafficKind,
    colorSeed: number,
    brakeMat: THREE.MeshBasicMaterial,
    strobeRedMat?: THREE.MeshBasicMaterial,
    strobeBlueMat?: THREE.MeshBasicMaterial
  ): THREE.Group => {
    const g = new THREE.Group();
    if (kind === 'cng') {
      const lower = new THREE.Mesh(cngBodyGeo, cngGreenMat);
      lower.position.y = 0.62;
      const cage = new THREE.Mesh(cngCageGeo, glassMat);
      cage.position.set(-0.22, 1.18, 0);
      const roof = new THREE.Mesh(cngTopGeo, cngYellowMat);
      roof.position.set(-0.18, 1.62, 0);
      const hl = new THREE.Mesh(lampGeo, headlightMat);
      hl.position.set(1.4, 0.72, 0);
      const tlL = new THREE.Mesh(tailLampGeo, brakeMat);
      tlL.position.set(-1.39, 0.66, -0.45);
      const tlR = new THREE.Mesh(tailLampGeo, brakeMat);
      tlR.position.set(-1.39, 0.66, 0.45);
      g.add(lower, cage, roof, hl, tlL, tlR);

      const wf = new THREE.Mesh(cngWheelGeo, tireMat);
      wf.position.set(1.02, 0.32, 0);
      const wbl = new THREE.Mesh(cngWheelGeo, tireMat);
      wbl.position.set(-0.95, 0.32, -0.74);
      const wbr = new THREE.Mesh(cngWheelGeo, tireMat);
      wbr.position.set(-0.95, 0.32, 0.74);
      g.add(wf, wbl, wbr);
    } else if (kind === 'bus') {
      const busMat = new THREE.MeshStandardMaterial({
        color: BUS_COLORS[colorSeed % BUS_COLORS.length],
        roughness: 0.42,
        metalness: 0.25,
      });
      disposables.push(busMat);

      const body = new THREE.Mesh(busBodyGeo, busMat);
      body.position.y = 1.72;
      const stripe = new THREE.Mesh(busStripeGeo, cngYellowMat);
      stripe.position.y = 1.25;
      const wins = new THREE.Mesh(busWinGeo, glassMat);
      wins.position.y = 2.02;
      const hlL = new THREE.Mesh(lampGeo, headlightMat);
      hlL.position.set(4.42, 0.85, -0.82);
      const hlR = new THREE.Mesh(lampGeo, headlightMat);
      hlR.position.set(4.42, 0.85, 0.82);
      const tlL = new THREE.Mesh(tailLampGeo, brakeMat);
      tlL.position.set(-4.42, 0.88, -0.88);
      const tlR = new THREE.Mesh(tailLampGeo, brakeMat);
      tlR.position.set(-4.42, 0.88, 0.88);
      g.add(body, stripe, wins, hlL, hlR, tlL, tlR);

      const bwCoords: Array<[number, number]> = [
        [2.9, -1.26],
        [2.9, 1.26],
        [-2.7, -1.26],
        [-2.7, 1.26],
      ];
      for (const [wx, wz] of bwCoords) {
        const w = new THREE.Mesh(busWheelGeo, tireMat);
        w.position.set(wx, 0.56, wz);
        g.add(w);
      }
    } else if (kind === 'hiace' || kind === 'townace' || kind === 'ambulance') {
      const bMat = kind === 'townace' ? vanSilverMat : vanWhiteMat;
      const body = new THREE.Mesh(vanBodyGeo, bMat);
      body.position.y = 1.24;
      const wins = new THREE.Mesh(vanWinGeo, glassMat);
      wins.position.set(0.15, 1.48, 0);
      g.add(body, wins);
      if (kind === 'ambulance') {
        const stripe = new THREE.Mesh(
          new THREE.BoxGeometry(4.9, 0.24, 2.09),
          ambulanceRedMat
        );
        stripe.position.y = 0.96;
        g.add(stripe);
        disposables.push(stripe.geometry);
      }
      if (strobeRedMat && strobeBlueMat) {
        const sR = new THREE.Mesh(strobeGeo, strobeRedMat);
        sR.position.set(0.9, 2.15, -0.35);
        const sB = new THREE.Mesh(strobeGeo, strobeBlueMat);
        sB.position.set(0.9, 2.15, 0.35);
        g.add(sR, sB);
      }
      const tlL = new THREE.Mesh(tailLampGeo, brakeMat);
      tlL.position.set(-2.45, 0.9, -0.72);
      const tlR = new THREE.Mesh(tailLampGeo, brakeMat);
      tlR.position.set(-2.45, 0.9, 0.72);
      g.add(tlL, tlR);
    } else if (kind === 'patrol' || kind === 'police' || kind === 'bd_police' || kind === 'vip_patrol' || kind === 'vip_lc') {
      const mat =
        kind === 'patrol'
          ? vanWhiteMat
          : kind === 'police' || kind === 'bd_police'
            ? new THREE.MeshStandardMaterial({
                color: kind === 'bd_police' ? 0x0b1f44 : 0x0f1f3d,
                roughness: 0.34,
                metalness: 0.42,
              })
            : vipBlackMat;
      if (kind === 'police' || kind === 'bd_police') disposables.push(mat);
      const lower = new THREE.Mesh(suvLowerGeo, mat);
      lower.position.y = 0.88;
      const cabin = new THREE.Mesh(suvCabinGeo, mat);
      cabin.position.set(-0.35, 1.72, 0);
      const hlL = new THREE.Mesh(lampGeo, headlightMat);
      hlL.position.set(2.62, 0.98, -0.75);
      const hlR = new THREE.Mesh(lampGeo, headlightMat);
      hlR.position.set(2.62, 0.98, 0.75);
      const tlL = new THREE.Mesh(tailLampGeo, brakeMat);
      tlL.position.set(-2.62, 0.98, -0.75);
      const tlR = new THREE.Mesh(tailLampGeo, brakeMat);
      tlR.position.set(-2.62, 0.98, 0.75);
      g.add(lower, cabin, hlL, hlR, tlL, tlR);
      if (strobeRedMat && strobeBlueMat) {
        const sR = new THREE.Mesh(strobeGeo, strobeRedMat);
        sR.position.set(0.2, 2.22, -0.34);
        const sB = new THREE.Mesh(strobeGeo, strobeBlueMat);
        sB.position.set(0.2, 2.22, 0.34);
        g.add(sR, sB);
      }
    } else {
      const mat =
        kind === 'cab'
          ? cabYellowMat
          : new THREE.MeshStandardMaterial({
              color: SEDAN_COLORS[colorSeed % SEDAN_COLORS.length],
              roughness: 0.34,
              metalness: 0.38,
            });
      if (kind !== 'cab') disposables.push(mat);

      const lower = new THREE.Mesh(sedanLowerGeo, mat);
      lower.position.y = 0.66;
      const cabin = new THREE.Mesh(sedanCabinGeo, mat);
      cabin.position.set(-0.2, 1.28, 0);
      const glass = new THREE.Mesh(sedanGlassGeo, glassMat);
      glass.position.set(-0.2, 1.26, 0);
      const hlL = new THREE.Mesh(lampGeo, headlightMat);
      hlL.position.set(2.22, 0.78, -0.68);
      const hlR = new THREE.Mesh(lampGeo, headlightMat);
      hlR.position.set(2.22, 0.78, 0.68);
      const tlL = new THREE.Mesh(tailLampGeo, brakeMat);
      tlL.position.set(-2.22, 0.78, -0.68);
      const tlR = new THREE.Mesh(tailLampGeo, brakeMat);
      tlR.position.set(-2.22, 0.78, 0.68);
      g.add(lower, cabin, glass, hlL, hlR, tlL, tlR);

      const wCoords: Array<[number, number]> = [
        [1.35, -0.98],
        [1.35, 0.98],
        [-1.35, -0.98],
        [-1.35, 0.98],
      ];
      for (const [wx, wz] of wCoords) {
        const w = new THREE.Mesh(wheelGeo, tireMat);
        w.position.set(wx, 0.42, wz);
        g.add(w);
      }
    }
    return g;
  };

  const cars: AmbientCar[] = [];
  // Allow full requested density across the entire Mirpur network (not capped by road count!)
  const spawnCount = usableRoads.length > 0 ? maxCars : 0;

  // 100% of regular NPC traffic uses the user's uploaded GLB models!
  // Black Nissan Patrol & Black Land Cruiser stay strictly in the VIP escort convoy.
  const npcCycle: TrafficKind[] = [
    'hiace',
    'townace',
    'patrol', // DEFAULT color Nissan Patrol Nismo!
    'bd_police', // Bangladesh Police Mitsubishi L200 Double Cab!
    'hiace',
    'ambulance',
    'townace',
    'police', // Dhaka Metropolitan Police Pickup patrolling regular streets!
    'patrol',
  ];

  // Prioritize a rich mix near spawn while covering EVERY road across Mirpur
  const roadsByDist = [...usableRoads].sort((a, b) => {
    const aMid = a.points[Math.floor(a.points.length * 0.5)];
    const bMid = b.points[Math.floor(b.points.length * 0.5)];
    const da = Math.hypot(aMid.x - world.spawnPoint.x, aMid.z - world.spawnPoint.z);
    const db = Math.hypot(bMid.x - world.spawnPoint.x, bMid.z - world.spawnPoint.z);
    return da - db;
  });

  const isSpotClear = (cx: number, cz: number, minGap: number): boolean => {
    const minSq = minGap * minGap;
    for (let k = 0; k < cars.length; k++) {
      const dx = cars[k].x - cx;
      const dz = cars[k].z - cz;
      if (dx * dx + dz * dz < minSq) return false;
    }
    return true;
  };

  for (let i = 0; i < spawnCount; i++) {
    const kind: TrafficKind = npcCycle[i % npcCycle.length];

    const brakeMat = new THREE.MeshBasicMaterial({ color: 0x5c1111 });
    disposables.push(brakeMat);

    let strobeRedMat: THREE.MeshBasicMaterial | undefined;
    let strobeBlueMat: THREE.MeshBasicMaterial | undefined;
    if (kind === 'ambulance' || kind === 'police' || kind === 'bd_police') {
      strobeRedMat = new THREE.MeshBasicMaterial({ color: 0xff1e1e });
      strobeBlueMat = new THREE.MeshBasicMaterial({ color: 0x1d4ed8 });
      disposables.push(strobeRedMat, strobeBlueMat);
    }

    const g = buildProceduralShell(kind, i, brakeMat, strobeRedMat, strobeBlueMat);

    let radius = 2.05;
    let halfL = 2.25;
    let halfW = 0.92;
    let mass = 1.5;
    let radarColor = '#94a3b8';
    let baseSpeed = 6.8 + (i % 4) * 1.1;

    if (kind === 'cng') {
      radius = 1.35;
      halfL = 1.4;
      halfW = 0.72;
      mass = 0.72;
      radarColor = '#22c55e';
      baseSpeed = 5.6 + (i % 3) * 1.1;
    } else if (kind === 'bus') {
      radius = 3.5;
      halfL = 4.4;
      halfW = 1.25;
      mass = 7.8;
      radarColor = '#ef4444';
      baseSpeed = 6.6 + (i % 2) * 1.3;
    } else if (kind === 'hiace') {
      radius = 2.2;
      halfL = 2.52;
      halfW = 0.94;
      mass = 2.15;
      radarColor = '#cbd5e1';
      baseSpeed = 6.8 + (i % 3) * 1.1;
    } else if (kind === 'townace') {
      radius = 2.05;
      halfL = 2.3;
      halfW = 0.88;
      mass = 1.85;
      radarColor = '#93c5fd';
      baseSpeed = 6.4 + (i % 3) * 1.0;
    } else if (kind === 'ambulance') {
      radius = 2.35;
      halfL = 2.65;
      halfW = 0.98;
      mass = 2.5;
      radarColor = '#fb7185';
      baseSpeed = 8.4 + (i % 2) * 1.4;
    } else if (kind === 'patrol') {
      radius = 2.35;
      halfL = 2.6;
      halfW = 1.04;
      mass = 2.75;
      radarColor = '#38bdf8';
      baseSpeed = 7.8 + (i % 3) * 1.2;
    } else if (kind === 'police') {
      radius = 2.35;
      halfL = 2.68;
      halfW = 1.0;
      mass = 2.85;
      radarColor = '#3b82f6';
      baseSpeed = 7.5 + (i % 3) * 1.1;
    } else if (kind === 'bd_police') {
      radius = 2.35;
      halfL = 2.62;
      halfW = 0.98;
      mass = 2.65;
      radarColor = '#2563eb';
      baseSpeed = 7.8 + (i % 3) * 1.1;
    } else if (kind === 'cab') {
      radarColor = '#f59e0b';
    }

    // Spawn strictly on populated IN-CITY road segments (never out on empty outer highways!)
    const activeSegs = inCitySegs.length > 0 ? inCitySegs : [];
    let road = spawnPool[i % spawnPool.length];
    let segIdx = 0;
    let dir: 1 | -1 = i % 2 === 0 ? 1 : -1;
    let t = 0.5;
    let laneFrac = i % 3 === 0 ? 0.25 : 0.34;
    let x = 0;
    let z = 0;
    let heading = 0;

    for (let attempt = 0; attempt < 16; attempt++) {
      if (activeSegs.length > 0) {
        const pick = activeSegs[(i * 19 + attempt * 37) % activeSegs.length];
        road = pick.road;
        segIdx = pick.segIdx;
      } else {
        road =
          i < Math.floor(spawnCount * 0.45) && attempt < 6
            ? roadsByDist[(i * 3 + attempt * 5) % Math.min(roadsByDist.length, 24)]
            : spawnPool[(i * 7 + attempt * 13) % spawnPool.length];
        segIdx = Math.min(
          road.points.length - 2,
          Math.floor((i * 1.7 + attempt * 2.3) % Math.max(1, road.points.length - 1))
        );
      }
      dir = (i + attempt) % 2 === 0 ? 1 : -1;
      t = 0.15 + ((i * 0.37 + attempt * 0.29) % 0.7);
      laneFrac =
        road.kind === 'main'
          ? (i + attempt) % 2 === 0
            ? 0.25
            : 0.34
          : 0.24;
      const a = road.points[segIdx];
      const b = road.points[segIdx + 1];
      const sx = b.x - a.x;
      const sz = b.z - a.z;
      const sLen = Math.hypot(sx, sz) || 1;
      const { nx, nz } = getLeftLaneNormal(sx, sz, sLen, dir);
      const laneOff = getRoadLaneOffset(road, laneFrac);
      x = a.x + sx * t + nx * laneOff;
      z = a.z + sz * t + nz * laneOff;
      heading = Math.atan2(sz * dir, sx * dir);
      if (isSpotClear(x, z, 11.5)) break;
    }

    g.position.set(x, 0.082, z);
    g.rotation.y = -heading;
    root.add(g);

    cars.push({
      mesh: g,
      kind,
      road,
      segIdx,
      t,
      dir,
      baseSpeed,
      speed: baseSpeed,
      x,
      z,
      visX: x,
      visZ: z,
      heading,
      visHeading: heading,
      radius,
      halfL,
      halfW,
      mass,
      radarColor,
      laneFrac,
      offsetX: 0,
      offsetZ: 0,
      knockVx: 0,
      knockVz: 0,
      hitYawOffset: 0,
      hitYawVel: 0,
      stoppedTimer: 0,
      hazardTimer: 0,
      hornCooldown: 0,
      hitCount: 0,
      damage: 0,
      isBraking: false,
      isStopped: false,
      brakeMat,
      smokeTimer: 0,
      junctionCooldown: 0,
      isVipConvoy: false,
      strobeRedMat,
      strobeBlueMat,
      wheelSpin: 0,
    });
  }

  // Create the 4-vehicle VIP Protocol Escort Convoy:
  // DMP Police Pickup lead -> Black Nissan Patrol -> Black Toyota Land Cruiser (VIP) -> Black Nissan Patrol
  let convoy: VipConvoyState | null = null;
  if (mainRoads.length > 0) {
    // Pick a wide IN-CITY main road segment close to player spawn
    const inCityMainSegs = inCitySegs.filter((s) => s.road.kind === 'main');
    let bestRoad = mainRoads[0];
    let segIdx = Math.min(
      bestRoad.points.length - 2,
      Math.floor(bestRoad.points.length / 2)
    );
    let bestDist = Infinity;
    if (inCityMainSegs.length > 0) {
      for (let m = 0; m < inCityMainSegs.length; m++) {
        const cand = inCityMainSegs[m];
        const d = Math.hypot(cand.mx - world.spawnPoint.x, cand.mz - world.spawnPoint.z);
        if (d < bestDist) {
          bestDist = d;
          bestRoad = cand.road;
          segIdx = cand.segIdx;
        }
      }
    } else {
      for (const r of mainRoads) {
        const mid = r.points[Math.floor(r.points.length / 2)];
        const d = Math.hypot(mid.x - world.spawnPoint.x, mid.z - world.spawnPoint.z);
        if (d < bestDist && r.points.length >= 2) {
          bestDist = d;
          bestRoad = r;
          segIdx = Math.min(r.points.length - 2, Math.floor(r.points.length / 2));
        }
      }
    }
    const p0 = bestRoad.points[segIdx];
    const p1 = bestRoad.points[segIdx + 1];
    const sx = p1.x - p0.x;
    const sz = p1.z - p0.z;
    const sLen = Math.hypot(sx, sz) || 1;
    const dir: 1 | -1 = 1;
    const ux = sx / sLen;
    const uz = sz / sLen;
    const laneOffset = bestRoad.width * 0.22;
    const { nx, nz } = getLeftLaneNormal(sx, sz, sLen, dir);
    const heading = Math.atan2(uz, ux);

    const leadX = p0.x + sx * 0.55 + nx * laneOffset;
    const leadZ = p0.z + sz * 0.55 + nz * laneOffset;
    const CONVOY_GAP = 9.0;

    const makeVipCar = (
      kind: TrafficKind,
      role: 'lead' | 'frontEscort' | 'vip' | 'rear',
      offsetBack: number
    ): AmbientCar => {
      const brakeMat = new THREE.MeshBasicMaterial({ color: 0x5c1111 });
      const strobeRedMat = new THREE.MeshBasicMaterial({ color: 0xff1e1e });
      const strobeBlueMat = new THREE.MeshBasicMaterial({ color: 0x2563eb });
      disposables.push(brakeMat, strobeRedMat, strobeBlueMat);

      const g = buildProceduralShell(kind, 0, brakeMat, strobeRedMat, strobeBlueMat);
      const x = leadX - ux * offsetBack;
      const z = leadZ - uz * offsetBack;
      g.position.set(x, 0.082, z);
      g.rotation.y = -heading;
      root.add(g);

      const car: AmbientCar = {
        mesh: g,
        kind,
        road: bestRoad,
        segIdx,
        t: 0.55,
        dir,
        baseSpeed: 8.4,
        speed: 8.4,
        x,
        z,
        visX: x,
        visZ: z,
        heading,
        visHeading: heading,
        radius: kind === 'vip_lc' ? 2.4 : 2.35,
        halfL: kind === 'vip_lc' ? 2.65 : kind === 'police' ? 2.68 : 2.6,
        halfW: kind === 'vip_lc' ? 1.02 : kind === 'police' ? 1.0 : 1.04,
        mass: kind === 'vip_lc' ? 3.9 : kind === 'police' ? 2.95 : 3.0,
        radarColor:
          kind === 'vip_lc' ? '#f8fafc' : kind === 'police' ? '#3b82f6' : '#38bdf8',
        laneFrac: 0.22,
        offsetX: 0,
        offsetZ: 0,
        knockVx: 0,
        knockVz: 0,
        hitYawOffset: 0,
        hitYawVel: 0,
        stoppedTimer: 0,
        hazardTimer: 0,
        hornCooldown: 0,
        hitCount: 0,
        damage: 0,
        isBraking: false,
        isStopped: false,
        brakeMat,
        smokeTimer: 0,
        junctionCooldown: 0,
        isVipConvoy: true,
        convoyRole: role,
        strobeRedMat,
        strobeBlueMat,
        wheelSpin: 0,
      };
      cars.push(car);
      return car;
    };

    const leadCar = makeVipCar('police', 'lead', 0);
    const frontEscortCar = makeVipCar('vip_patrol', 'frontEscort', CONVOY_GAP);
    const vipCar = makeVipCar('vip_lc', 'vip', CONVOY_GAP * 2);
    const rearCar = makeVipCar('vip_patrol', 'rear', CONVOY_GAP * 3);

    // Seed initial smooth straight breadcrumb trail behind lead DMP Police Pickup
    const trail: TrailSample[] = [];
    for (let d = 34; d >= 0; d -= 1.5) {
      trail.push({
        x: leadX - ux * d,
        z: leadZ - uz * d,
        heading,
        dist: 34 - d,
      });
    }

    convoy = { leadCar, frontEscortCar, vipCar, rearCar, trail, totalDist: 34 };
  }

  return {
    root,
    cars,
    roads: usableRoads,
    inCitySegs,
    isSegInCity,
    convoy,
    graph,
    headlightMat,
    disposables,
  };
}

/**
 * Upgrades matching NPC traffic & VIP escort convoy vehicles with the loaded
 * 3D .glb templates (keeping black Patrol & clean black Land Cruiser strictly
 * in the VIP escort motorcade!).
 */
export function attachGlbModelsToTraffic(
  rig: AmbientTrafficRig | null,
  templates: VehicleGlbTemplates
): number {
  if (!rig) return 0;
  let swapped = 0;

  for (let i = 0; i < rig.cars.length; i++) {
    const car = rig.cars[i];
    if (car.glbAttached) continue;
    const key = glbKeyForKind(car.kind);
    if (!key) continue;
    const tpl = templates.models[key];
    if (!tpl) continue;

    // Clear procedural placeholder shell — leave the imported GLB 100% pure/default (NO extra boxes or lights!)
    while (car.mesh.children.length > 0) {
      car.mesh.remove(car.mesh.children[0]);
    }

    // Rig live spinning & steering wheel pivots (plus native lightbar LED nodes) on ALL GLB models
    const rigged = instantiateVehicleWithWheels(tpl, key);
    car.mesh.add(rigged.root);
    car.frontWheelHubs = rigged.frontWheelHubs;
    car.wheelMeshes = rigged.wheelMeshes;
    car.ledBlueNode = rigged.ledBlueNode;
    car.ledRedNode = rigged.ledRedNode;
    car.glbAttached = true;
    swapped++;
  }
  return swapped;
}

export function getTrafficCarLabel(kind: TrafficKind): string {
  switch (kind) {
    case 'vip_lc':
      return 'VIP Land Cruiser';
    case 'vip_patrol':
      return 'VIP Nissan Patrol';
    case 'police':
      return 'DMP Police Pickup';
    case 'bd_police':
      return 'BD Police L200';
    case 'patrol':
      return 'Nissan Patrol';
    case 'ambulance':
      return 'Hiace Ambulance';
    case 'hiace':
      return 'Toyota Hiace';
    case 'townace':
      return 'Toyota Townace';
    case 'cng':
      return 'CNG';
    case 'cab':
      return 'Cab';
    case 'bus':
      return 'Bus';
    default:
      return 'Car';
  }
}

/**
 * Removes an NPC/VIP car from ambient traffic simulation (when hijacked by player)
 * without disposing its mesh so it can move seamlessly into drivableFleet.
 */
export function removeCarFromTraffic(
  rig: AmbientTrafficRig,
  car: AmbientCar
): void {
  const idx = rig.cars.indexOf(car);
  if (idx !== -1) {
    rig.cars.splice(idx, 1);
  }
  if (car.mesh.parent === rig.root) {
    rig.root.remove(car.mesh);
  }
  if (
    rig.convoy &&
    (rig.convoy.leadCar === car ||
      rig.convoy.frontEscortCar === car ||
      rig.convoy.vipCar === car ||
      rig.convoy.rearCar === car)
  ) {
    // Release remaining escort vehicles so they continue driving independently
    const { leadCar, frontEscortCar, vipCar, rearCar } = rig.convoy;
    for (const c of [leadCar, frontEscortCar, vipCar, rearCar]) {
      if (c !== car) {
        c.convoyRole = undefined;
        c.isVipConvoy = false;
      }
    }
    rig.convoy = null;
  }
}

/**
 * GTA 6-style tough tiered vehicle impact physics:
 * - Light taps (< 11 m/s): soft nudge, brief slowdown, NO hazard lights, NO smoke!
 * - Moderate bumps (11..23 m/s): solid shove, horn, brief stop (2–3.8s), minor damage.
 * - Heavy crashes (>= 23 m/s or damage >= 0.72): real recoil/twist, hazards, smoke!
 */
export function applyImpactToTrafficCar(
  car: AmbientCar,
  nx: number,
  nz: number,
  playerVx: number,
  playerVz: number,
  playerInVehicle: boolean,
  playerMass: number
): TrafficHitEvent {
  const carPushX = -nx;
  const carPushZ = -nz;
  const relVx = playerVx - Math.cos(car.heading) * car.speed;
  const relVz = playerVz - Math.sin(car.heading) * car.speed;
  const impactSpeed = Math.max(0, relVx * carPushX + relVz * carPushZ);
  const rawSpeed = Math.hypot(playerVx, playerVz);
  const effectiveImpact = Math.max(impactSpeed, rawSpeed * 0.48);

  const massRatio = playerInVehicle
    ? Math.min(2.1, playerMass / Math.max(0.6, car.mass))
    : 0.06;

  if (!playerInVehicle) {
    car.knockVx += carPushX * 0.22;
    car.knockVz += carPushZ * 0.22;
    if (car.stoppedTimer < 1.8) {
      car.stoppedTimer = 1.8;
    }
    car.isBraking = true;
    const shouldHonk = car.hornCooldown <= 0;
    if (shouldHonk) car.hornCooldown = 2.0;
    return {
      shouldHonk,
      isCng: car.kind === 'cng',
      impactSpeed: effectiveImpact,
      contactX: car.x + nx * car.radius * 0.85,
      contactZ: car.z + nz * car.radius * 0.85,
    };
  }

  // Tier 1: Light touch / scrape
  if (effectiveImpact < 11) {
    const shove = Math.min(4.2, effectiveImpact * 0.34 * massRatio);
    car.knockVx += carPushX * shove;
    car.knockVz += carPushZ * shove;
    car.hitYawVel +=
      (Math.cos(car.heading) * carPushZ - Math.sin(car.heading) * carPushX) *
      Math.min(0.45, effectiveImpact * 0.025 * massRatio);
    car.speed = Math.max(0, car.speed * 0.62);
    car.stoppedTimer = Math.max(car.stoppedTimer, 0.55 + effectiveImpact * 0.04);
    car.damage = Math.min(1, car.damage + effectiveImpact * 0.004);
    car.isBraking = true;
    const shouldHonk = effectiveImpact > 5.5 && car.hornCooldown <= 0;
    if (shouldHonk) car.hornCooldown = 2.2;
    return {
      shouldHonk,
      isCng: car.kind === 'cng',
      impactSpeed: effectiveImpact,
      contactX: car.x + nx * car.radius * 0.85,
      contactZ: car.z + nz * car.radius * 0.85,
    };
  }

  // Tier 2: Moderate collision vs Tier 3: Heavy high-speed crash
  const isHeavy = effectiveImpact >= 23;
  const shove = Math.min(isHeavy ? 18 : 9.5, effectiveImpact * (isHeavy ? 0.68 : 0.45) * massRatio);
  car.knockVx += carPushX * shove;
  car.knockVz += carPushZ * shove;

  const cross =
    Math.cos(car.heading) * carPushZ - Math.sin(car.heading) * carPushX;
  car.hitYawVel +=
    cross * Math.min(isHeavy ? 3.2 : 1.35, effectiveImpact * (isHeavy ? 0.085 : 0.045) * massRatio);

  car.hitCount += 1;
  const dmgGain = isHeavy
    ? 0.34 + Math.min(0.32, (effectiveImpact - 23) * 0.015)
    : 0.14 + Math.min(0.14, (effectiveImpact - 11) * 0.012);
  car.damage = Math.min(1, car.damage + dmgGain * (0.7 + Math.min(0.6, massRatio * 0.35)));

  car.isBraking = true;
  if (isHeavy || car.damage >= 0.72) {
    car.isStopped = true;
    car.speed = 0;
    const dur = 6.0 + Math.min(5.0, effectiveImpact * 0.14);
    car.stoppedTimer = Math.max(car.stoppedTimer, dur);
    car.hazardTimer = Math.max(car.hazardTimer, dur + 3.0);
  } else {
    car.speed = Math.max(0, car.speed * 0.25);
    car.stoppedTimer = Math.max(car.stoppedTimer, 2.0 + Math.min(1.8, (effectiveImpact - 11) * 0.14));
  }

  const shouldHonk = car.hornCooldown <= 0;
  if (shouldHonk) {
    car.hornCooldown = 1.9;
  }

  return {
    shouldHonk,
    isCng: car.kind === 'cng',
    impactSpeed: effectiveImpact,
    contactX: car.x + nx * car.radius * 0.85,
    contactZ: car.z + nz * car.radius * 0.85,
  };
}

export function stepAmbientTraffic(
  rig: AmbientTrafficRig | null,
  dt: number,
  playerX = Infinity,
  playerZ = Infinity,
  playerRadius = 0,
  elapsedSec = 0
): void {
  if (!rig) return;
  const clampedDt = Math.min(dt, 0.05);
  const cars = rig.cars;
  const convoy = rig.convoy;

  // Determine whether any member of the VIP motorcade is hit/halted (whole convoy waits together!)
  const convoyHalted =
    convoy !== null &&
    (convoy.leadCar.stoppedTimer > 0 ||
      convoy.frontEscortCar.stoppedTimer > 0 ||
      convoy.vipCar.stoppedTimer > 0 ||
      convoy.rearCar.stoppedTimer > 0);

  const TRAFFIC_CULL_SQ = 185 * 185;
  const RECYCLE_DIST_SQ = 520 * 520;
  const inCitySegs = rig.inCitySegs;

  // Only recycle cars that are COMPLETELY off-screen (> 520m away) onto distant
  // IN-CITY segments (> 205m from player) so cars NEVER visibly teleport or enter empty outer land!
  const recycleCarInCity = (car: AmbientCar): void => {
    if (!Number.isFinite(playerX) || inCitySegs.length === 0) return;
    for (let attempt = 0; attempt < 20; attempt++) {
      const pick = inCitySegs[Math.floor(Math.random() * inCitySegs.length)];
      const { road, segIdx } = pick;
      const a = road.points[segIdx];
      const b = road.points[segIdx + 1];
      const t = 0.15 + Math.random() * 0.7;
      const sx = b.x - a.x;
      const sz = b.z - a.z;
      const px = a.x + sx * t;
      const pz = a.z + sz * t;
      const dSq = (px - playerX) ** 2 + (pz - playerZ) ** 2;
      // Never spawn closer than 205m (past visual cull radius!)
      if (dSq < 205 * 205 || dSq > 460 * 460) continue;

      const sLen = Math.hypot(sx, sz) || 1;
      const dir: 1 | -1 = Math.random() < 0.5 ? 1 : -1;
      const laneFrac =
        road.kind === 'main' ? (Math.random() < 0.5 ? 0.25 : 0.34) : 0.24;
      const { nx, nz } = getLeftLaneNormal(sx, sz, sLen, dir);
      const laneOff = getRoadLaneOffset(road, laneFrac);
      const rx = px + nx * laneOff;
      const rz = pz + nz * laneOff;

      let clear = true;
      for (let k = 0; k < cars.length; k++) {
        const o = cars[k];
        if (o === car) continue;
        const odx = o.x - rx;
        const odz = o.z - rz;
        if (odx * odx + odz * odz < 12 * 12) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;

      car.road = road;
      car.segIdx = segIdx;
      car.t = t;
      car.dir = dir;
      car.laneFrac = laneFrac;
      car.turn = undefined;
      car.x = rx;
      car.z = rz;
      car.visX = rx;
      car.visZ = rz;
      const hd = Math.atan2(sz * dir, sx * dir);
      car.heading = hd;
      car.visHeading = hd;
      car.offsetX = 0;
      car.offsetZ = 0;
      car.knockVx = 0;
      car.knockVz = 0;
      car.hitYawOffset = 0;
      car.hitYawVel = 0;
      car.speed = car.baseSpeed * 0.85;
      car.isStopped = false;
      car.isBraking = false;
      car.junctionCooldown = 0.85;
      car.pendingNodeKey = undefined;
      car.pendingBranch = null;
      car.pendingIsSharpBend = false;
      car.intersectionStuckTimer = 0;
      car.waitTimer = 0;
      return;
    }
  };

  for (let i = 0; i < cars.length; i++) {
    const car = cars[i];

    // Only recycle completely invisible far-off regular cars (> 520m) onto distant in-city streets
    const cdx = car.visX - playerX;
    const cdz = car.visZ - playerZ;
    const distSq = cdx * cdx + cdz * cdz;
    if (
      !car.isVipConvoy &&
      car.stoppedTimer <= 0 &&
      car.hazardTimer <= 0 &&
      Number.isFinite(playerX) &&
      distSq > RECYCLE_DIST_SQ
    ) {
      recycleCarInCity(car);
    }

    // Distance cull far-off vehicles from rendering (huge GPU draw-call win for detailed GLB traffic!)
    const ncdx = car.visX - playerX;
    const ncdz = car.visZ - playerZ;
    const isNear = !Number.isFinite(playerX) || ncdx * ncdx + ncdz * ncdz <= TRAFFIC_CULL_SQ;
    car.mesh.visible = isNear;

    // Update emergency strobe flashers: procedural fallback OR native GLB lightbar LED nodes on DMP Police Pickup!
    if (isNear) {
      if (car.ledBlueNode && car.ledRedNode) {
        const phase = Math.floor(elapsedSec * 7.5 + (car.isVipConvoy ? 0 : i)) % 2;
        const redOn = phase === 0;
        const blueOn = phase === 1;
        car.ledRedNode.visible = redOn;
        car.ledRedNode.scale.setScalar(redOn ? 1 : 0.001);
        car.ledBlueNode.visible = blueOn;
        car.ledBlueNode.scale.setScalar(blueOn ? 1 : 0.001);
      } else if (!car.glbAttached && car.strobeRedMat && car.strobeBlueMat) {
        const phase = Math.floor(elapsedSec * 7.5 + (car.isVipConvoy ? 0 : i)) % 2;
        car.strobeRedMat.color.setHex(phase === 0 ? 0xff2222 : 0x3b0a0a);
        car.strobeBlueMat.color.setHex(phase === 1 ? 0x3b82f6 : 0x0a1c3f);
      }
    }

    if (car.hornCooldown > 0) car.hornCooldown = Math.max(0, car.hornCooldown - clampedDt);
    if (car.hazardTimer > 0) car.hazardTimer = Math.max(0, car.hazardTimer - clampedDt);
    if (car.junctionCooldown > 0) car.junctionCooldown = Math.max(0, car.junctionCooldown - clampedDt);

    if (Math.hypot(car.knockVx, car.knockVz) > 0.02) {
      car.offsetX += car.knockVx * clampedDt;
      car.offsetZ += car.knockVz * clampedDt;
      const friction = Math.exp(-4.6 * clampedDt);
      car.knockVx *= friction;
      car.knockVz *= friction;
    }
    if (Math.abs(car.hitYawVel) > 0.01) {
      car.hitYawOffset += car.hitYawVel * clampedDt;
      car.hitYawOffset = Math.max(-0.95, Math.min(0.95, car.hitYawOffset));
      car.hitYawVel *= Math.exp(-4.8 * clampedDt);
    }

    // VIP escort & principal cars strictly trail behind the lead DMP Police Pickup!
    if (
      convoy &&
      (car.convoyRole === 'frontEscort' ||
        car.convoyRole === 'vip' ||
        car.convoyRole === 'rear')
    ) {
      if (car.stoppedTimer > 0) {
        car.stoppedTimer = Math.max(0, car.stoppedTimer - clampedDt);
      } else {
        car.offsetX *= Math.exp(-1.1 * clampedDt);
        car.offsetZ *= Math.exp(-1.1 * clampedDt);
        car.hitYawOffset *= Math.exp(-1.6 * clampedDt);
      }

      const gap =
        car.convoyRole === 'frontEscort'
          ? 9.0
          : car.convoyRole === 'vip'
            ? 18.0
            : 27.0;
      const sample = sampleTrailAtDist(convoy.trail, convoy.totalDist - gap);
      if (sample) {
        car.x = sample.x + car.offsetX;
        car.z = sample.z + car.offsetZ;
        car.heading = sample.heading + car.hitYawOffset;
      }
      car.isBraking = convoyHalted || convoy.leadCar.isBraking;
      car.isStopped = convoyHalted || convoy.leadCar.isStopped;
      car.speed = convoyHalted ? 0 : convoy.leadCar.speed;

      const blend = Math.min(1, clampedDt * (convoyHalted ? 14 : 7.5));
      if (Math.hypot(car.x - car.visX, car.z - car.visZ) > 26) {
        car.visX = car.x;
        car.visZ = car.z;
        car.visHeading = car.heading;
      } else {
        car.visX += (car.x - car.visX) * blend;
        car.visZ += (car.z - car.visZ) * blend;
        car.visHeading = wrapAngle(
          car.visHeading + wrapAngle(car.heading - car.visHeading) * blend
        );
      }

      const convoyHeadingDiff = wrapAngle(car.heading - car.visHeading);
      const targetSteer = Math.max(-0.56, Math.min(0.56, convoyHeadingDiff * 1.45));
      car.steerAngle = (car.steerAngle ?? 0) + (targetSteer - (car.steerAngle ?? 0)) * Math.min(1, clampedDt * 8);
      continue;
    }

    const pts = car.road.points;
    if (pts.length < 2) continue;

    const fwdX = Math.cos(car.heading);
    const fwdZ = Math.sin(car.heading);

    // Pre-compute upcoming node / stop-line geometry when driving along a road segment
    const safeSeg = Math.max(0, Math.min(pts.length - 2, car.segIdx));
    const segA = pts[safeSeg];
    const segB = pts[safeSeg + 1];
    const segDx = segB.x - segA.x;
    const segDz = segB.z - segA.z;
    const segLen = Math.hypot(segDx, segDz) || 1;
    const endPtIdx = car.dir > 0 ? safeSeg + 1 : safeSeg;
    const distToNode = Math.max(0, (car.dir > 0 ? 1 - car.t : car.t) * segLen);
    const isRoadEnd = car.dir > 0 ? endPtIdx >= pts.length - 1 : endPtIdx <= 0;
    const nextSegIdx = car.dir > 0 ? safeSeg + 1 : safeSeg - 1;
    const leavesCitySoon = !isRoadEnd && !rig.isSegInCity(car.road, nextSegIdx);
    const nodeKey = `${car.road.id}:${endPtIdx}`;
    const hasCrossRoads = rig.graph.junctions.has(nodeKey);
    const crossW = rig.graph.junctionWidth.get(nodeKey) ?? car.road.width;
    const stopBackDist = hasCrossRoads
      ? Math.min(segLen * 0.44, Math.max(4.6, crossW * 0.5 + car.halfL + 1.35))
      : Math.min(segLen * 0.35, car.halfL + 2.2);

    if (!car.turn && distToNode <= Math.max(stopBackDist + 7.5, 13.0)) {
      const approachKey = `${car.road.id}:${safeSeg}:${car.dir}:${endPtIdx}`;
      if (car.pendingNodeKey !== approachKey) {
        car.pendingNodeKey = approachKey;
        const mustBranch = isRoadEnd || leavesCitySoon;
        car.pendingBranch =
          mustBranch || car.junctionCooldown <= 0
            ? pickNextBranch(car, rig.graph, endPtIdx, mustBranch, rig.isSegInCity)
            : null;
        let sharpBend = false;
        if (!car.pendingBranch && !mustBranch) {
          const nA = car.dir > 0 ? pts[nextSegIdx] : pts[nextSegIdx + 1];
          const nB = car.dir > 0 ? pts[nextSegIdx + 1] : pts[nextSegIdx];
          const nextH = Math.atan2(nB.z - nA.z, nB.x - nA.x);
          sharpBend = Math.abs(wrapAngle(nextH - car.heading)) > 0.35;
        }
        car.pendingIsSharpBend = sharpBend;
        car.pendingStopDist = stopBackDist;
        car.pendingCrossWidth = crossW;
      }
    }

    const activeTurn = car.turn;
    const jx = pts[endPtIdx].x;
    const jz = pts[endPtIdx].z;
    // Inner conflict zone strictly smaller than stopBackDist so waiting cars never lock each other out
    const boxR = Math.max(4.0, Math.min(7.4, crossW * 0.42) + 0.8);
    const approachingJunction =
      !activeTurn &&
      (hasCrossRoads || Boolean(car.pendingBranch) || Boolean(car.pendingIsSharpBend)) &&
      distToNode <= stopBackDist + 9.5;
    const pendingTurnAngle = car.pendingBranch
      ? wrapAngle(car.pendingBranch.heading - car.heading)
      : 0;
    const pendingIsRightTurn = pendingTurnAngle > 0.38;

    // Precompute exit-lane anchor if planning a branch turn so we don't enter a backed-up exit
    let exitCheckX = jx;
    let exitCheckZ = jz;
    let exitDirX = fwdX;
    let exitDirZ = fwdZ;
    if (car.pendingBranch) {
      const b = car.pendingBranch;
      const bPts = b.road.points;
      const bSeg = Math.max(0, Math.min(bPts.length - 2, b.segIdx));
      const ba = bPts[bSeg];
      const bb = bPts[bSeg + 1];
      const bsx = bb.x - ba.x;
      const bsz = bb.z - ba.z;
      const bLen = Math.hypot(bsx, bsz) || 1;
      exitDirX = (bsx / bLen) * b.dir;
      exitDirZ = (bsz / bLen) * b.dir;
      const { nx: bnx, nz: bnz } = getLeftLaneNormal(bsx, bsz, bLen, b.dir);
      const bLaneOff = getRoadLaneOffset(
        b.road,
        b.road.kind === 'main' ? car.laneFrac : 0.2
      );
      const clearDist = Math.min(bLen * 0.48, Math.max(4.5, (car.road.width + b.road.width) * 0.34));
      const exitT = Math.max(0.06, Math.min(0.94, b.t + (b.dir * clearDist) / bLen));
      exitCheckX = ba.x + bsx * exitT + bnx * bLaneOff;
      exitCheckZ = ba.z + bsz * exitT + bnz * bLaneOff;
    }

    // Precompute 3 lookahead path probes (handles BOTH straight roads and active Bezier turns!)
    let p0x = car.visX + fwdX * 3.8;
    let p0z = car.visZ + fwdZ * 3.8;
    let p0fx = fwdX;
    let p0fz = fwdZ;
    let p1x = car.visX + fwdX * 7.8;
    let p1z = car.visZ + fwdZ * 7.8;
    let p1fx = fwdX;
    let p1fz = fwdZ;
    let p2x = car.visX + fwdX * 12.2;
    let p2z = car.visZ + fwdZ * 12.2;
    let p2fx = fwdX;
    let p2fz = fwdZ;

    if (activeTurn) {
      const len = activeTurn.arcLen || 1;
      const u0 = activeTurn.dist / len;
      const s0 = evalBezierPoint(activeTurn, u0 + 3.5 / len);
      const l0 = Math.hypot(s0.tx, s0.tz) || 1;
      p0x = s0.x;
      p0z = s0.z;
      p0fx = s0.tx / l0;
      p0fz = s0.tz / l0;

      const s1 = evalBezierPoint(activeTurn, u0 + 7.2 / len);
      const l1 = Math.hypot(s1.tx, s1.tz) || 1;
      p1x = s1.x;
      p1z = s1.z;
      p1fx = s1.tx / l1;
      p1fz = s1.tz / l1;

      const s2 = evalBezierPoint(activeTurn, u0 + 11.2 / len);
      const l2 = Math.hypot(s2.tx, s2.tz) || 1;
      p2x = s2.x;
      p2z = s2.z;
      p2fx = s2.tx / l2;
      p2fz = s2.tz / l2;
    }

    let blockedAhead = false;
    let holdAtStopLine = false;
    let minGap = Infinity;

    if (car.isStopped && car.stoppedTimer <= 0) {
      car.waitTimer = (car.waitTimer ?? 0) + clampedDt;
    } else {
      car.waitTimer = 0;
    }
    if (activeTurn && car.isStopped && car.stoppedTimer <= 0) {
      car.intersectionStuckTimer = (car.intersectionStuckTimer ?? 0) + clampedDt;
    } else {
      car.intersectionStuckTimer = 0;
    }
    const forceClearIntersection =
      Boolean(activeTurn) && (car.intersectionStuckTimer ?? 0) > 1.75;
    // Staggered stop-line release breaks 4-way gridlocks one vehicle at a time
    const forceStopLineRelease =
      !activeTurn && (car.waitTimer ?? 0) > 3.2 + (i % 4) * 0.65;

    if (car.stoppedTimer > 0) {
      car.stoppedTimer = Math.max(0, car.stoppedTimer - clampedDt);
      blockedAhead = true;
    } else if (car.convoyRole === 'lead' && convoyHalted) {
      blockedAhead = true;
    } else {
      car.offsetX *= Math.exp(-1.1 * clampedDt);
      car.offsetZ *= Math.exp(-1.1 * clampedDt);
      car.hitYawOffset *= Math.exp(-1.6 * clampedDt);

      // Check player against direct lane path + curved turn sweep (tight lateral margin so adjacent lanes flow!)
      const pdx = playerX - car.visX;
      const pdz = playerZ - car.visZ;
      const pDist = Math.hypot(pdx, pdz);
      const playerHalfW = Math.min(playerRadius, 1.12);
      const safePlayerDist = car.halfL + playerRadius + 9.5;
      if (pDist < safePlayerDist) {
        const along = pdx * fwdX + pdz * fwdZ;
        const lat = Math.abs(-pdx * fwdZ + pdz * fwdX);
        if (along > 0.2 && along < car.halfL + playerRadius + 5.8 && lat < car.halfW + playerHalfW + 0.42) {
          minGap = Math.min(minGap, along - car.halfL - playerRadius);
          blockedAhead = true;
        } else if (activeTurn) {
          const checkPlayerProbe = (px: number, pz: number) =>
            Math.hypot(playerX - px, playerZ - pz) < car.halfW + playerHalfW + 0.9;
          if (checkPlayerProbe(p0x, p0z) || checkPlayerProbe(p1x, p1z) || checkPlayerProbe(p2x, p2z)) {
            blockedAhead = true;
          }
        }
      }

      if (!blockedAhead) {
        const turnU = activeTurn ? activeTurn.dist / (activeTurn.arcLen || 1) : 0;
        for (let j = 0; j < cars.length; j++) {
          if (i === j) continue;
          const other = cars[j];
          // Don't let the convoy lead car block on its own trailing escort SUVs!
          if (car.isVipConvoy && other.isVipConvoy) continue;

          const odx = other.visX - car.visX;
          const odz = other.visZ - car.visZ;
          const maxCheck = approachingJunction
            ? Math.max(car.halfL + other.halfL + 16, distToNode + boxR + 16)
            : car.halfL + other.halfL + 15.5;
          const dSq = odx * odx + odz * odz;
          if (dSq > maxCheck * maxCheck) continue;

          const along = odx * fwdX + odz * fwdZ;
          const lat = Math.abs(-odx * fwdZ + odz * fwdX);
          const ofx = Math.cos(other.visHeading);
          const ofz = Math.sin(other.visHeading);
          const alignDot = fwdX * ofx + fwdZ * ofz;

          // 0) Pre-junction stop-line reservation check (ignores cars merely stopped outside at their own stop line!)
          if (
            approachingJunction &&
            !forceStopLineRelease &&
            distToNode >= stopBackDist - 1.2
          ) {
            const ojDx = other.visX - jx;
            const ojDz = other.visZ - jz;
            const distOtherJ = Math.hypot(ojDx, ojDz);
            const otherInsideBox =
              distOtherJ < boxR + 0.4 &&
              (Boolean(other.turn) || other.speed > 1.0 || distOtherJ < 4.5);
            const sameIncomingLane = alignDot > 0.72 && along < 0;

            if (otherInsideBox && !sameIncomingLane) {
              holdAtStopLine = true;
            }

            // Cross-street vehicle actively moving toward the junction & closer than us
            if (
              !holdAtStopLine &&
              Math.abs(alignDot) < 0.72 &&
              distOtherJ < boxR + other.halfL + 5.0 &&
              other.speed > 1.8
            ) {
              const towardJDot = (-ojDx * ofx - ojDz * ofz) / (distOtherJ || 1);
              if (towardJDot > 0.62) {
                const otherPriority =
                  (other.isVipConvoy && !car.isVipConvoy) ||
                  (!car.isVipConvoy &&
                    (Boolean(other.turn) || distOtherJ < distToNode - 1.5));
                if (otherPriority) {
                  holdAtStopLine = true;
                }
              }
            }

            // LHT right turn across opposing lane: hold at stop line if oncoming traffic is approaching!
            if (
              !holdAtStopLine &&
              pendingIsRightTurn &&
              alignDot < -0.65 &&
              !other.isStopped &&
              other.speed > 1.5 &&
              distOtherJ < 20.0
            ) {
              const towardJDot = (-ojDx * ofx - ojDz * ofz) / (distOtherJ || 1);
              if (towardJDot > 0.65) {
                holdAtStopLine = true;
              }
            }

            // Exit lane guard: don't enter intersection if exit lane is already blocked right past junction
            if (!holdAtStopLine && car.pendingBranch) {
              const exDx = other.visX - exitCheckX;
              const exDz = other.visZ - exitCheckZ;
              if (
                Math.hypot(exDx, exDz) < car.halfL + other.halfL + 2.2 &&
                exitDirX * ofx + exitDirZ * ofz > 0.55 &&
                (other.isStopped || other.speed < 1.5)
              ) {
                holdAtStopLine = true;
              }
            }

            if (holdAtStopLine) {
              const lineGap = Math.max(0, distToNode - stopBackDist);
              minGap = Math.min(minGap, lineGap);
              if (lineGap <= 1.2) {
                blockedAhead = true;
              }
            }
          }

          // 1) Immediate same-lane following with distance-scaled braking gap
          if (
            alignDot > 0.58 &&
            along > 0.15 &&
            along < car.halfL + other.halfL + 9.2 &&
            lat < car.halfW + other.halfW + 0.45
          ) {
            const bumperGap = along - car.halfL - other.halfL;
            minGap = Math.min(minGap, bumperGap);
            if (bumperGap < 4.4) {
              blockedAhead = true;
            }
          }

          // 2) Turn-arc sweep & exit-lane collision prevention (only yields to cars INSIDE box or ahead in exit!)
          if (activeTurn) {
            const checkProbeHit = (px: number, pz: number, pfx: number, pfz: number): boolean => {
              const rdx = other.visX - px;
              const rdz = other.visZ - pz;
              const pAlong = Math.abs(rdx * pfx + rdz * pfz);
              const pLat = Math.abs(-rdx * pfz + rdz * pfx);
              return (
                pAlong < car.halfL + other.halfL + 0.85 &&
                pLat < car.halfW + other.halfW + 0.48
              );
            };
            const hitNear = along > -0.15 && checkProbeHit(p0x, p0z, p0fx, p0fz);
            const hitMid = checkProbeHit(p1x, p1z, p1fx, p1fz);
            const hitExit = checkProbeHit(p2x, p2z, p2fx, p2fz);

            if (hitNear) {
              const nearGap = Math.hypot(odx, odz) - car.halfL - other.halfL;
              minGap = Math.min(minGap, Math.max(0, nearGap));
              if (!forceClearIntersection || nearGap < 1.1) {
                blockedAhead = true;
                break;
              }
            } else if (!forceClearIntersection && (hitMid || (turnU < 0.78 && hitExit))) {
              const pAlign = p1fx * ofx + p1fz * ofz;
              const sameWayExit = pAlign > 0.6;
              const otherTurnU = other.turn
                ? other.turn.dist / (other.turn.arcLen || 1)
                : 0;
              // Never yield mid-intersection to external cars waiting outside (!other.turn && stopped/slow)!
              const otherAlreadyInCurve =
                Boolean(other.turn) &&
                (otherTurnU > turnU + 0.06 ||
                  (Math.abs(otherTurnU - turnU) <= 0.06 && j < i));
              const otherPriority =
                sameWayExit ||
                (other.isVipConvoy && !car.isVipConvoy) ||
                (!car.isVipConvoy && otherAlreadyInCurve);
              if (otherPriority) {
                minGap = Math.min(minGap, 3.2);
                blockedAhead = true;
                break;
              }
            }

            // Early-entry oncoming check for LHT right turns (only before crossing centerline!)
            if (!forceClearIntersection && activeTurn.isRightTurn && turnU < 0.16) {
              const crossMidX = activeTurn.p1x;
              const crossMidZ = activeTurn.p1z;
              const otherToCrossX = crossMidX - other.visX;
              const otherToCrossZ = crossMidZ - other.visZ;
              const distToCross = Math.hypot(otherToCrossX, otherToCrossZ);
              if (distToCross < 20 && !other.isStopped) {
                const approachDot =
                  (otherToCrossX / (distToCross || 1)) * ofx +
                  (otherToCrossZ / (distToCross || 1)) * ofz;
                if (approachDot > 0.72 && other.speed > 1.2) {
                  minGap = Math.min(minGap, 2.2);
                  blockedAhead = true;
                  break;
                }
              }
            }
          }

          // 3) Cross-traffic collision guard (never yields to stationary cars stopped on side streets!)
          if (
            !activeTurn &&
            !forceStopLineRelease &&
            Math.abs(alignDot) < 0.72 &&
            along > 0.2 &&
            along < car.halfL + other.halfL + 6.0 &&
            lat < car.halfW + other.halfL + 1.8
          ) {
            const otherAlongMe = -odx * ofx - odz * ofz;
            const otherLatMe = Math.abs(odx * ofz - odz * ofx);
            const pathCrossSoon =
              otherAlongMe > -other.halfL - 0.5 &&
              otherAlongMe < 9.5 &&
              otherLatMe < other.halfW + car.halfL + 1.8;
            if (pathCrossSoon) {
              // Physically obstructing our immediate path OR actively moving cross-traffic with priority
              const blockingOurLane = otherAlongMe < other.halfL + 1.6 && lat < car.halfW + other.halfL + 0.6;
              const movingCrossPriority =
                other.speed > 1.4 &&
                ((other.isVipConvoy && !car.isVipConvoy) ||
                  (!car.isVipConvoy &&
                    !other.isVipConvoy &&
                    (Boolean(other.turn) || other.speed > car.speed + 1.2)));
              if (blockingOurLane || movingCrossPriority) {
                const crossGap = Math.max(0, along - car.halfL - other.halfW - 0.4);
                minGap = Math.min(minGap, crossGap);
                if (crossGap < 4.2) {
                  blockedAhead = true;
                  break;
                }
              }
            }
          }

          // 4) Oncoming head-on emergency stop only if physically overlapping the same lane
          if (
            alignDot < -0.7 &&
            along > 0.2 &&
            along < car.halfL + other.halfL + 3.6 &&
            lat < car.halfW + other.halfW - 0.08
          ) {
            const headGap = Math.max(0, along - car.halfL - other.halfL);
            minGap = Math.min(minGap, headGap);
            blockedAhead = true;
            break;
          }
        }
      }
    }

    // Distance-scaled cruise speed & hard bumper braking prevent vehicles sliding through each other
    let desiredCruiseSpeed = activeTurn
      ? Math.min(
          car.baseSpeed,
          forceClearIntersection
            ? 3.4
            : activeTurn.isUTurn
              ? 5.0
              : activeTurn.isRightTurn
                ? 5.8
                : 6.6
        )
      : car.baseSpeed;

    if (minGap < 9.0) {
      const gapCap = minGap <= 1.25 ? 0 : (minGap - 1.25) * 1.45;
      desiredCruiseSpeed = Math.min(desiredCruiseSpeed, gapCap);
    }

    if (blockedAhead || minGap <= 1.25) {
      car.isBraking = true;
      const decel = minGap < 2.2 ? 25.0 : 15.0;
      car.speed = Math.max(0, car.speed - decel * clampedDt);
      if (minGap <= 0.65) {
        car.speed = 0;
      }
      if (car.speed < 0.25) {
        car.speed = 0;
        car.isStopped = true;
      }
    } else {
      car.isBraking = car.speed > desiredCruiseSpeed + 0.8;
      car.isStopped = false;
      if (car.speed > desiredCruiseSpeed) {
        car.speed = Math.max(desiredCruiseSpeed, car.speed - 8.5 * clampedDt);
      } else {
        car.speed = Math.min(desiredCruiseSpeed, car.speed + 2.6 * clampedDt);
      }
    }

    let targetHeading = car.heading;
    let rawX = car.x;
    let rawZ = car.z;

    if (car.turn) {
      const turn = car.turn;
      if (car.speed > 0.01) {
        turn.dist += car.speed * clampedDt;
      }
      const u = turn.dist / (turn.arcLen || 1);
      if (u >= 1) {
        // Hand off seamlessly onto target road at exact exit point (zero jump!)
        car.road = turn.targetRoad;
        car.segIdx = turn.targetSegIdx;
        car.dir = turn.targetDir;
        car.t = turn.targetT;
        car.laneFrac = turn.targetLaneFrac;
        car.turn = undefined;
        car.pendingNodeKey = undefined;
        car.pendingBranch = null;
        car.pendingIsSharpBend = false;
        car.intersectionStuckTimer = 0;
        car.waitTimer = 0;
        car.junctionCooldown = 0.85;

        const tp = car.road.points;
        const p0 = tp[Math.min(car.segIdx, tp.length - 2)];
        const p1 = tp[Math.min(car.segIdx + 1, tp.length - 1)];
        const sx = p1.x - p0.x;
        const sz = p1.z - p0.z;
        const sLen = Math.hypot(sx, sz) || 1;
        const { nx, nz } = getLeftLaneNormal(sx, sz, sLen, car.dir);
        const laneOff = getRoadLaneOffset(car.road, car.laneFrac);
        rawX = p0.x + sx * car.t + nx * laneOff + car.offsetX;
        rawZ = p0.z + sz * car.t + nz * laneOff + car.offsetZ;
        targetHeading = Math.atan2(sz * car.dir, sx * car.dir) + car.hitYawOffset;
      } else {
        const pt = evalBezierPoint(turn, u);
        rawX = pt.x + car.offsetX;
        rawZ = pt.z + car.offsetZ;
        const tLen = Math.hypot(pt.tx, pt.tz);
        if (tLen > 0.001) {
          targetHeading = Math.atan2(pt.tz, pt.tx) + car.hitYawOffset;
        }
      }
    } else {
      if (car.speed > 0.01) {
        car.t += (car.dir * car.speed * clampedDt) / segLen;
      }

      const newDistRemain = Math.max(0, (car.dir > 0 ? 1 - car.t : car.t) * segLen);
      const triggerStopDist = car.pendingStopDist ?? stopBackDist;
      // Right turns (crossing center line in LHT) travel straight closer to box center before curving;
      // Left turns hug the near left curb right from the stop line!
      const turnStartDist = pendingIsRightTurn
        ? Math.min(triggerStopDist, Math.max(2.4, crossW * 0.24 + 0.9))
        : triggerStopDist;

      // Initiate smooth LHT Bezier cornering so vehicles move strictly LEFT lane -> LEFT lane
      if (
        !holdAtStopLine &&
        newDistRemain <= turnStartDist &&
        (car.pendingBranch || car.pendingIsSharpBend)
      ) {
        if (car.pendingBranch) {
          const branch = car.pendingBranch;
          const laneFrac =
            branch.road.kind === 'main' ? Math.max(0.26, car.laneFrac) : 0.24;
          car.turn = buildSmoothTurnCurve(
            car.x,
            car.z,
            car.heading,
            car.road.width,
            branch.road,
            branch.segIdx,
            branch.dir,
            branch.t,
            laneFrac
          );
          car.junctionCooldown = 1.2;
          car.pendingBranch = null;
          car.pendingIsSharpBend = false;
        } else if (car.pendingIsSharpBend && !isRoadEnd && !leavesCitySoon) {
          car.turn = buildSmoothTurnCurve(
            car.x,
            car.z,
            car.heading,
            car.road.width,
            car.road,
            nextSegIdx,
            car.dir,
            car.dir > 0 ? 0.01 : 0.99,
            car.laneFrac
          );
          car.pendingIsSharpBend = false;
        }
      } else if (holdAtStopLine && newDistRemain < triggerStopDist - 0.15 && distToNode >= triggerStopDist - 0.5) {
        // Hold nose strictly behind the stop line if intersection is occupied!
        car.t = car.dir > 0 ? Math.max(0, 1 - triggerStopDist / segLen) : Math.min(1, triggerStopDist / segLen);
      } else if (!car.turn && (car.t >= 1 || car.t <= 0)) {
        const mustBranch = isRoadEnd || leavesCitySoon;
        const branch =
          car.pendingBranch ??
          (mustBranch || car.junctionCooldown <= 0
            ? pickNextBranch(car, rig.graph, endPtIdx, mustBranch, rig.isSegInCity)
            : null);
        if (branch) {
          const laneFrac = branch.road.kind === 'main' ? car.laneFrac : 0.2;
          car.turn = buildSmoothTurnCurve(
            car.x,
            car.z,
            car.heading,
            car.road.width,
            branch.road,
            branch.segIdx,
            branch.dir,
            branch.t,
            laneFrac
          );
          car.junctionCooldown = 1.2;
          car.pendingBranch = null;
          car.pendingIsSharpBend = false;
        } else if (!isRoadEnd && !leavesCitySoon) {
          const nA = car.dir > 0 ? pts[nextSegIdx] : pts[nextSegIdx + 1];
          const nB = car.dir > 0 ? pts[nextSegIdx + 1] : pts[nextSegIdx];
          const nextH = Math.atan2(nB.z - nA.z, nB.x - nA.x);
          if (Math.abs(wrapAngle(nextH - car.heading)) > 0.35) {
            car.turn = buildSmoothTurnCurve(
              car.x,
              car.z,
              car.heading,
              car.road.width,
              car.road,
              nextSegIdx,
              car.dir,
              car.dir > 0 ? 0.01 : 0.99,
              car.laneFrac
            );
          } else {
            car.segIdx = nextSegIdx;
            car.t = car.dir > 0 ? car.t - 1 : car.t + 1;
            car.pendingNodeKey = undefined;
          }
        } else {
          car.turn = buildSmoothUTurnCurve(car, car.road, safeSeg, car.dir > 0 ? -1 : 1);
          car.junctionCooldown = 1.0;
          car.pendingNodeKey = undefined;
        }
      }

      if (car.turn) {
        const pt = evalBezierPoint(car.turn, car.turn.dist / (car.turn.arcLen || 1));
        rawX = pt.x + car.offsetX;
        rawZ = pt.z + car.offsetZ;
        const tLen = Math.hypot(pt.tx, pt.tz);
        if (tLen > 0.001) {
          targetHeading = Math.atan2(pt.tz, pt.tx) + car.hitYawOffset;
        }
      } else {
        const activePts = car.road.points;
        const p0 = activePts[Math.min(car.segIdx, activePts.length - 2)];
        const p1 = activePts[Math.min(car.segIdx + 1, activePts.length - 1)];
        const sx = p1.x - p0.x;
        const sz = p1.z - p0.z;
        const sLen = Math.hypot(sx, sz) || 1;
        const laneOffset = getRoadLaneOffset(car.road, car.laneFrac);
        const { nx, nz } = getLeftLaneNormal(sx, sz, sLen, car.dir);

        rawX = p0.x + sx * car.t + nx * laneOffset + car.offsetX;
        rawZ = p0.z + sz * car.t + nz * laneOffset + car.offsetZ;
        const roadHeading = Math.atan2(sz * car.dir, sx * car.dir);
        targetHeading = roadHeading + car.hitYawOffset;
      }
    }

    car.x = rawX;
    car.z = rawZ;
    car.heading = targetHeading;

    const blend = Math.min(1, clampedDt * (car.stoppedTimer > 0 ? 12 : 7.5));
    const posGap = Math.hypot(car.x - car.visX, car.z - car.visZ);
    const moveStep = Math.min(posGap, Math.max(car.speed, 4.5) * 1.65 * clampedDt + 0.06);
    if (posGap > 0.001) {
      const s = Math.min(blend, moveStep / posGap);
      car.visX += (car.x - car.visX) * s;
      car.visZ += (car.z - car.visZ) * s;
    }
    const hDiff = wrapAngle(car.heading - car.visHeading);
    const maxYawStep =
      (car.stoppedTimer > 0
        ? 3.2
        : Math.max(0.75, Math.min(2.15, car.speed * 0.34))) * clampedDt;
    const yawStep = Math.max(
      -maxYawStep,
      Math.min(maxYawStep, hDiff * Math.min(1, clampedDt * 6.5))
    );
    car.visHeading = wrapAngle(car.visHeading + yawStep);

    // Record breadcrumb trail for the VIP escort motorcade whenever lead Patrol moves
    if (convoy && car.convoyRole === 'lead') {
      const last = convoy.trail[convoy.trail.length - 1];
      const stepD = Math.hypot(car.visX - last.x, car.visZ - last.z);
      if (stepD >= 0.45 && stepD < 25) {
        convoy.totalDist += stepD;
        convoy.trail.push({
          x: car.visX,
          z: car.visZ,
          heading: car.visHeading,
          dist: convoy.totalDist,
        });
        while (
          convoy.trail.length > 2 &&
          convoy.totalDist - convoy.trail[0].dist > 44
        ) {
          convoy.trail.shift();
        }
      }
    }

    // Track realistic front-wheel steering angle proportional to upcoming curve curvature
    let steerDiff = wrapAngle(car.heading - car.visHeading);
    if (car.turn) {
      const lookU = Math.min(1, car.turn.dist / (car.turn.arcLen || 1) + 0.22);
      const aheadPt = evalBezierPoint(car.turn, lookU);
      const aheadLen = Math.hypot(aheadPt.tx, aheadPt.tz);
      if (aheadLen > 0.001) {
        steerDiff = wrapAngle(Math.atan2(aheadPt.tz, aheadPt.tx) - car.visHeading);
      }
    }
    const targetSteer =
      car.speed > 0.35 ? Math.max(-0.56, Math.min(0.56, steerDiff * 1.35)) : 0;
    car.steerAngle = (car.steerAngle ?? 0) + (targetSteer - (car.steerAngle ?? 0)) * Math.min(1, clampedDt * 8.5);
  }

  // Pairwise oriented footprint overlap guard: prevents any two NPC vehicles from fusing together
  for (let i = 0; i < cars.length; i++) {
    const a = cars[i];
    const afx = Math.cos(a.visHeading);
    const afz = Math.sin(a.visHeading);
    const arx = -afz;
    const arz = afx;

    for (let j = i + 1; j < cars.length; j++) {
      const b = cars[j];
      const dx = b.visX - a.visX;
      const dz = b.visZ - a.visZ;
      const maxD = a.halfL + b.halfL + 0.4;
      if (dx * dx + dz * dz >= maxD * maxD) continue;

      const bfx = Math.cos(b.visHeading);
      const bfz = Math.sin(b.visHeading);
      const brx = -bfz;
      const brz = bfx;

      const cDot = Math.abs(afx * bfx + afz * bfz);
      const sDot = Math.abs(afx * brx + afz * brz);

      const ua = dx * afx + dz * afz;
      const va = dx * arx + dz * arz;
      const extAFwd = a.halfL + b.halfL * cDot + b.halfW * sDot + 0.14;
      const extALat = a.halfW + b.halfL * sDot + b.halfW * cDot + 0.14;
      const penAFwd = extAFwd - Math.abs(ua);
      const penALat = extALat - Math.abs(va);
      if (penAFwd <= 0 || penALat <= 0) continue;

      const ub = dx * bfx + dz * bfz;
      const vb = dx * brx + dz * brz;
      const extBFwd = b.halfL + a.halfL * cDot + a.halfW * sDot + 0.14;
      const extBLat = b.halfW + a.halfL * sDot + a.halfW * cDot + 0.14;
      const penBFwd = extBFwd - Math.abs(ub);
      const penBLat = extBLat - Math.abs(vb);
      if (penBFwd <= 0 || penBLat <= 0) continue;

      let bestPen = penAFwd;
      let sepX = afx * (ua >= 0 ? 1 : -1);
      let sepZ = afz * (ua >= 0 ? 1 : -1);
      if (penALat < bestPen) {
        bestPen = penALat;
        sepX = arx * (va >= 0 ? 1 : -1);
        sepZ = arz * (va >= 0 ? 1 : -1);
      }
      if (penBFwd < bestPen) {
        bestPen = penBFwd;
        sepX = bfx * (ub >= 0 ? 1 : -1);
        sepZ = bfz * (ub >= 0 ? 1 : -1);
      }
      if (penBLat < bestPen) {
        bestPen = penBLat;
        sepX = brx * (vb >= 0 ? 1 : -1);
        sepZ = brz * (vb >= 0 ? 1 : -1);
      }

      const push = Math.min(0.45, bestPen * 0.65);
      // Priority car (convoy, stopped longer, or lower speed ahead) yields minimally
      let wA = 0.5;
      let wB = 0.5;
      if (a.isVipConvoy && !b.isVipConvoy) {
        wA = 0.1;
        wB = 0.9;
      } else if (b.isVipConvoy && !a.isVipConvoy) {
        wA = 0.9;
        wB = 0.1;
      } else if (ua > 0.4) {
        // b is ahead of a along a's heading -> push a backward
        wA = 0.85;
        wB = 0.15;
      } else if (ua < -0.4) {
        wA = 0.15;
        wB = 0.85;
      }

      const axPush = -sepX * push * wA;
      const azPush = -sepZ * push * wA;
      const bxPush = sepX * push * wB;
      const bzPush = sepZ * push * wB;

      a.visX += axPush;
      a.visZ += azPush;
      a.offsetX = Math.max(-1.45, Math.min(1.45, a.offsetX + axPush * 0.5));
      a.offsetZ = Math.max(-1.45, Math.min(1.45, a.offsetZ + azPush * 0.5));
      if (wA > 0.6) a.speed = Math.min(a.speed, 0.5);

      b.visX += bxPush;
      b.visZ += bzPush;
      b.offsetX = Math.max(-1.45, Math.min(1.45, b.offsetX + bxPush * 0.5));
      b.offsetZ = Math.max(-1.45, Math.min(1.45, b.offsetZ + bzPush * 0.5));
      if (wB > 0.6) b.speed = Math.min(b.speed, 0.5);
    }
  }

  // Final visual transform & wheel animation sync
  for (let i = 0; i < cars.length; i++) {
    const car = cars[i];
    if (!car.mesh.visible) continue;

    car.mesh.position.set(car.visX, 0.084, car.visZ);
    car.mesh.rotation.y = -car.visHeading;

    if (car.frontWheelHubs && car.frontWheelHubs.length > 0) {
      for (let h = 0; h < car.frontWheelHubs.length; h++) {
        car.frontWheelHubs[h].rotation.y = -(car.steerAngle ?? 0) * 0.62;
      }
    }

    if (car.wheelMeshes && car.wheelMeshes.length > 0) {
      car.wheelSpin = (car.wheelSpin ?? 0) + (car.speed * clampedDt) / 0.42;
      for (let w = 0; w < car.wheelMeshes.length; w++) {
        car.wheelMeshes[w].rotation.z = -car.wheelSpin;
      }
    }

    if (car.convoyRole && car.convoyRole !== 'lead') {
      if (!car.glbAttached) {
        if (car.hazardTimer > 0 || (convoyHalted && car.isStopped)) {
          const blinkOn = Math.floor(elapsedSec * 4.5) % 2 === 0;
          car.brakeMat.color.setHex(blinkOn ? 0xff4500 : 0x5c1111);
        } else if (car.isBraking) {
          car.brakeMat.color.setHex(0xff1e1e);
        } else {
          car.brakeMat.color.setHex(0x5c1111);
        }
      }
      continue;
    }

    const targetPitch = car.isBraking && car.speed > 0.5 ? 0.032 : 0;
    car.mesh.rotation.z +=
      (targetPitch - car.mesh.rotation.z) * Math.min(1, clampedDt * 10);

    if (!car.glbAttached) {
      if (car.hazardTimer > 0) {
        const blinkOn = Math.floor(elapsedSec * 4.5) % 2 === 0;
        car.brakeMat.color.setHex(blinkOn ? 0xff4500 : 0x5c1111);
      } else if (car.isBraking || car.isStopped) {
        car.brakeMat.color.setHex(0xff1e1e);
      } else {
        car.brakeMat.color.setHex(0x5c1111);
      }
    }
  }
}

export function disposeAmbientTraffic(rig: AmbientTrafficRig): void {
  for (const d of rig.disposables) d.dispose();
}
