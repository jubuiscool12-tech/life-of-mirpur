import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { BuildingData, ZoneWorldData } from '../types/world';

export interface ModernBuildingsRig {
  root: THREE.Group;
  count: number;
  disposables: Array<{ dispose: () => void }>;
}

const PROTECTED_KINDS = new Set([
  'hospital',
  'school',
  'mosque',
  'church',
  'market',
  'civic',
  'tin_shed',
]);

interface FootprintMetrics {
  angle: number;
  len: number;
  wid: number;
  area: number;
  centerX: number;
  centerZ: number;
  fillRatio: number;
}

function measureBuildingFootprint(b: BuildingData): FootprintMetrics | null {
  const ring = b.ring;
  if (ring.length < 3) return null;

  let area2 = 0;
  let longest = 0;
  let bestAngle = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const c = ring[(i + 1) % ring.length];
    area2 += a.x * c.z - c.x * a.z;
    const dx = c.x - a.x;
    const dz = c.z - a.z;
    const d = Math.hypot(dx, dz);
    if (d > longest) {
      longest = d;
      bestAngle = Math.atan2(dz, dx);
    }
  }
  const area = Math.abs(area2) * 0.5;
  if (area < 120 || longest < 11) return null;

  const ux = Math.cos(bestAngle);
  const uz = Math.sin(bestAngle);
  const nx = -uz;
  const nz = ux;

  let minU = Infinity;
  let maxU = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const rx = ring[i].x - b.centroid.x;
    const rz = ring[i].z - b.centroid.z;
    const u = rx * ux + rz * uz;
    const n = rx * nx + rz * nz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (n < minN) minN = n;
    if (n > maxN) maxN = n;
  }
  const len = maxU - minU;
  const wid = maxN - minN;
  if (len < 10 || wid < 7) return null;

  const midU = (minU + maxU) * 0.5;
  const midN = (minN + maxN) * 0.5;
  const centerX = b.centroid.x + midU * ux + midN * nx;
  const centerZ = b.centroid.z + midU * uz + midN * nz;
  const fillRatio = area / Math.max(1, len * wid);

  return { angle: bestAngle, len, wid, area, centerX, centerZ, fillRatio };
}

function isFootprintClearOfRoads(
  metrics: FootprintMetrics,
  world: ZoneWorldData,
  margin = 1.15
): boolean {
  const ux = Math.cos(metrics.angle);
  const uz = Math.sin(metrics.angle);
  const nx = -uz;
  const nz = ux;
  const hl = metrics.len * 0.5;
  const hw = metrics.wid * 0.5;

  const samplePts: Array<{ x: number; z: number }> = [
    { x: metrics.centerX, z: metrics.centerZ },
    { x: metrics.centerX + ux * hl + nx * hw, z: metrics.centerZ + uz * hl + nz * hw },
    { x: metrics.centerX + ux * hl - nx * hw, z: metrics.centerZ + uz * hl - nz * hw },
    { x: metrics.centerX - ux * hl + nx * hw, z: metrics.centerZ - uz * hl + nz * hw },
    { x: metrics.centerX - ux * hl - nx * hw, z: metrics.centerZ - uz * hl - nz * hw },
    { x: metrics.centerX + ux * hl, z: metrics.centerZ + uz * hl },
    { x: metrics.centerX - ux * hl, z: metrics.centerZ - uz * hl },
    { x: metrics.centerX + nx * hw, z: metrics.centerZ + nz * hw },
    { x: metrics.centerX - nx * hw, z: metrics.centerZ - nz * hw },
  ];

  const diag = Math.hypot(hl, hw) + margin;
  for (let rIdx = 0; rIdx < world.roads.length; rIdx++) {
    const road = world.roads[rIdx];
    const clear = road.width * 0.5 + margin;
    if (
      metrics.centerX + diag < road.minX - clear ||
      metrics.centerX - diag > road.maxX + clear ||
      metrics.centerZ + diag < road.minZ - clear ||
      metrics.centerZ - diag > road.maxZ + clear
    ) {
      continue;
    }
    const clearSq = clear * clear;
    for (let s = 0; s < road.points.length - 1; s++) {
      const a = road.points[s];
      const b = road.points[s + 1];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const lenSq = vx * vx + vz * vz;
      if (lenSq < 1e-6) continue;
      for (let p = 0; p < samplePts.length; p++) {
        const pt = samplePts[p];
        const t = Math.max(
          0,
          Math.min(1, ((pt.x - a.x) * vx + (pt.z - a.z) * vz) / lenSq)
        );
        const dx = pt.x - (a.x + vx * t);
        const dz = pt.z - (a.z + vz * t);
        if (dx * dx + dz * dz < clearSq) return false;
      }
    }
  }
  return true;
}

/**
 * Selects exactly 3–4 well-spaced residential/apartment buildings across Mirpur
 * to be replaced with the uploaded modern_residential_building.glb model.
 * Never adds extra buildings or places them in the middle of roads.
 */
export function selectModernBuildingIds(
  world: ZoneWorldData,
  maxCount = 4
): Set<number> {
  const candidates: Array<{
    b: BuildingData;
    metrics: FootprintMetrics;
    dist: number;
    score: number;
  }> = [];

  for (let i = 0; i < world.buildings.length; i++) {
    const b = world.buildings[i];
    if (b.structureKind && PROTECTED_KINDS.has(b.structureKind)) continue;
    if (
      b.featureKind === 'hospital' ||
      b.featureKind === 'school' ||
      b.featureKind === 'tin_shed' ||
      b.isTinShed ||
      b.isFeaturedLandmark
    ) {
      continue;
    }
    if (
      b.kind !== 'residential' &&
      b.kind !== 'apartments' &&
      b.kind !== 'generic'
    ) {
      continue;
    }

    const metrics = measureBuildingFootprint(b);
    if (!metrics) continue;
    // Choose only clean rectangular lots with guaranteed road clearance so the apartment model fits flush
    if (metrics.fillRatio < 0.84) continue;
    const aspect = metrics.len / Math.max(1, metrics.wid);
    if (aspect > 2.2) continue;
    if (!isFootprintClearOfRoads(metrics, world, 1.35)) continue;

    const dist = Math.hypot(
      b.centroid.x - world.spawnPoint.x,
      b.centroid.z - world.spawnPoint.z
    );
    // Keep them visible near the playable core while avoiding overlapping spawn
    if (dist < 28 || dist > 260) continue;

    // Prefer footprints matching the ~23.9m × 16.0m (ratio ~1.49) modern apartment GLB
    const ratioDiff = Math.abs(aspect - 1.49);
    const sizeScore = -Math.abs(metrics.len - 22) * 0.4;
    const distScore = -Math.abs(dist - 95) * 0.1;
    const score = (b.kind === 'apartments' ? 6 : 2) - ratioDiff * 5 + sizeScore + distScore;

    candidates.push({ b, metrics, dist, score });
  }

  candidates.sort((a, b) => b.score - a.score);

  const selected = new Set<number>();
  const chosenCenters: Array<{ x: number; z: number }> = [];
  const MIN_SPACING_SQ = 72 * 72;

  for (let i = 0; i < candidates.length && selected.size < maxCount; i++) {
    const c = candidates[i];
    let tooClose = false;
    for (let j = 0; j < chosenCenters.length; j++) {
      const dx = c.b.centroid.x - chosenCenters[j].x;
      const dz = c.b.centroid.z - chosenCenters[j].z;
      if (dx * dx + dz * dz < MIN_SPACING_SQ) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;
    selected.add(c.b.id);
    chosenCenters.push({ x: c.b.centroid.x, z: c.b.centroid.z });
  }

  return selected;
}

const EXTERIOR_CULL_DIRS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
  [0.65, -0.35, 0.65],
  [-0.65, -0.35, 0.65],
  [0.65, -0.35, -0.65],
  [-0.65, -0.35, -0.65],
  [0.65, 0.35, 0.65],
  [-0.65, 0.35, 0.65],
  [0.65, 0.35, -0.65],
  [-0.65, 0.35, -0.65],
];

interface CulledTriRef {
  bucketIdx: number;
  triOffset: number;
  i0: number;
  i1: number;
  i2: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  cx: number;
  cy: number;
  cz: number;
  nx: number;
  ny: number;
  nz: number;
}

/**
 * Converts a loaded GLB building into a hollow paper-thin exterior shell:
 * - Runs a multi-view orthographic depth-buffer occlusion test (5 axis + 8 corner angles)
 *   to strip strictly hidden interior rooms, floor slabs, stairwells, and bottom underside faces.
 * - Preserves compact INDEXED geometries (compacts vertices down to only those referenced by kept tris).
 * - Enforces THREE.FrontSide culling so backfaces/interiors are never drawn.
 */
function stripInteriorToPaperShell(
  template: THREE.Group,
  disposables: Array<{ dispose: () => void }>
): void {
  interface MeshBucket {
    mat: THREE.Material;
    pos: Float32Array;
    norm: Float32Array;
    uv: Float32Array | null;
    keptIndices: number[];
    origTris: number;
    origVerts: number;
  }

  const buckets: MeshBucket[] = [];
  const allTris: CulledTriRef[] = [];
  const oldGeos: THREE.BufferGeometry[] = [];
  const _v = new THREE.Vector3();
  const _n = new THREE.Vector3();
  const _nMat = new THREE.Matrix3();

  template.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const srcGeo = mesh.geometry;
    oldGeos.push(srcGeo);

    const posAttr = srcGeo.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!posAttr || posAttr.count < 3) return;
    if (!srcGeo.getAttribute('normal')) {
      srcGeo.computeVertexNormals();
    }
    const normAttr = srcGeo.getAttribute('normal') as THREE.BufferAttribute;
    const uvAttr = srcGeo.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const idxAttr = srcGeo.getIndex();
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (!mat) return;

    const vCount = posAttr.count;
    const posArr = new Float32Array(vCount * 3);
    const normArr = new Float32Array(vCount * 3);
    const uvArr = uvAttr ? new Float32Array(vCount * 2) : null;

    _nMat.getNormalMatrix(mesh.matrixWorld);
    for (let i = 0; i < vCount; i++) {
      _v.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i)).applyMatrix4(mesh.matrixWorld);
      posArr[i * 3] = _v.x;
      posArr[i * 3 + 1] = _v.y;
      posArr[i * 3 + 2] = _v.z;

      _n.set(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i)).applyMatrix3(_nMat).normalize();
      normArr[i * 3] = _n.x;
      normArr[i * 3 + 1] = _n.y;
      normArr[i * 3 + 2] = _n.z;

      if (uvArr && uvAttr) {
        uvArr[i * 2] = uvAttr.getX(i);
        uvArr[i * 2 + 1] = uvAttr.getY(i);
      }
    }

    const triCount = Math.floor((idxAttr ? idxAttr.count : vCount) / 3);
    const bucketIdx = buckets.length;
    buckets.push({
      mat,
      pos: posArr,
      norm: normArr,
      uv: uvArr,
      keptIndices: [],
      origTris: triCount,
      origVerts: vCount,
    });

    for (let t = 0; t < triCount; t++) {
      const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
      const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;

      const ax = posArr[i0 * 3];
      const ay = posArr[i0 * 3 + 1];
      const az = posArr[i0 * 3 + 2];
      const bx = posArr[i1 * 3];
      const by = posArr[i1 * 3 + 1];
      const bz = posArr[i1 * 3 + 2];
      const cx = posArr[i2 * 3];
      const cy = posArr[i2 * 3 + 1];
      const cz = posArr[i2 * 3 + 2];

      const e1x = bx - ax;
      const e1y = by - ay;
      const e1z = bz - az;
      const e2x = cx - ax;
      const e2y = cy - ay;
      const e2z = cz - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const nl = Math.hypot(nx, ny, nz);
      // Drop degenerate & tiny micro-detail triangles (handles/railings/trim slivers) for low-quality shell
      if (nl < 0.04) continue;

      const unx = nx / nl;
      const uny = ny / nl;
      const unz = nz / nl;
      const midY = (ay + by + cy) / 3;
      // Drop hidden ground-contact underside faces immediately
      if (uny < -0.7 && midY < 0.35) continue;

      allTris.push({
        bucketIdx,
        triOffset: t,
        i0,
        i1,
        i2,
        ax,
        ay,
        az,
        bx,
        by,
        bz,
        cx,
        cy,
        cz,
        nx: unx,
        ny: uny,
        nz: unz,
      });
    }
  });

  // Compute exterior visibility via fast 96x96 orthographic depth-buffer rasterization
  const res = 96;
  const visible = new Uint8Array(allTris.length);
  const zbuf = new Float32Array(res * res);
  const idbuf = new Int32Array(res * res);
  const projU = new Float32Array(allTris.length * 3);
  const projV = new Float32Array(allTris.length * 3);
  const projD = new Float32Array(allTris.length * 3);

  for (let dIdx = 0; dIdx < EXTERIOR_CULL_DIRS.length; dIdx++) {
    const rawD = EXTERIOR_CULL_DIRS[dIdx];
    const fLen = Math.hypot(rawD[0], rawD[1], rawD[2]);
    const fx = rawD[0] / fLen;
    const fy = rawD[1] / fLen;
    const fz = rawD[2] / fLen;

    const upRefX = Math.abs(fy) > 0.9 ? 0 : 0;
    const upRefY = Math.abs(fy) > 0.9 ? 0 : 1;
    const upRefZ = Math.abs(fy) > 0.9 ? 1 : 0;

    let rx = upRefY * fz - upRefZ * fy;
    let ry = upRefZ * fx - upRefX * fz;
    let rz = upRefX * fy - upRefY * fx;
    const rLen = Math.hypot(rx, ry, rz) || 1;
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;

    const ux = fy * rz - fz * ry;
    const uy = fz * rx - fx * rz;
    const uz = fx * ry - fy * rx;

    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;

    for (let i = 0; i < allTris.length; i++) {
      const tr = allTris[i];
      const base = i * 3;
      const u0 = tr.ax * rx + tr.ay * ry + tr.az * rz;
      const v0 = tr.ax * ux + tr.ay * uy + tr.az * uz;
      const d0 = tr.ax * fx + tr.ay * fy + tr.az * fz;
      const u1 = tr.bx * rx + tr.by * ry + tr.bz * rz;
      const v1 = tr.bx * ux + tr.by * uy + tr.bz * uz;
      const d1 = tr.bx * fx + tr.by * fy + tr.bz * fz;
      const u2 = tr.cx * rx + tr.cy * ry + tr.cz * rz;
      const v2 = tr.cx * ux + tr.cy * uy + tr.cz * uz;
      const d2 = tr.cx * fx + tr.cy * fy + tr.cz * fz;
      projU[base] = u0;
      projU[base + 1] = u1;
      projU[base + 2] = u2;
      projV[base] = v0;
      projV[base + 1] = v1;
      projV[base + 2] = v2;
      projD[base] = d0;
      projD[base + 1] = d1;
      projD[base + 2] = d2;

      if (u0 < uMin) uMin = u0;
      if (u1 < uMin) uMin = u1;
      if (u2 < uMin) uMin = u2;
      if (u0 > uMax) uMax = u0;
      if (u1 > uMax) uMax = u1;
      if (u2 > uMax) uMax = u2;
      if (v0 < vMin) vMin = v0;
      if (v1 < vMin) vMin = v1;
      if (v2 < vMin) vMin = v2;
      if (v0 > vMax) vMax = v0;
      if (v1 > vMax) vMax = v1;
      if (v2 > vMax) vMax = v2;
    }

    const su = (res - 1) / (uMax - uMin || 1);
    const sv = (res - 1) / (vMax - vMin || 1);
    zbuf.fill(-1e9);
    idbuf.fill(-1);

    // Pass 1: build exterior depth buffer
    for (let i = 0; i < allTris.length; i++) {
      const tr = allTris[i];
      if (tr.nx * fx + tr.ny * fy + tr.nz * fz < -0.02) continue;
      const base = i * 3;
      const u0 = (projU[base] - uMin) * su;
      const v0 = (projV[base] - vMin) * sv;
      const d0 = projD[base];
      const u1 = (projU[base + 1] - uMin) * su;
      const v1 = (projV[base + 1] - vMin) * sv;
      const d1 = projD[base + 1];
      const u2 = (projU[base + 2] - uMin) * su;
      const v2 = (projV[base + 2] - vMin) * sv;
      const d2 = projD[base + 2];

      const minU = Math.max(0, Math.floor(Math.min(u0, u1, u2)));
      const maxU = Math.min(res - 1, Math.ceil(Math.max(u0, u1, u2)));
      const minV = Math.max(0, Math.floor(Math.min(v0, v1, v2)));
      const maxV = Math.min(res - 1, Math.ceil(Math.max(v0, v1, v2)));
      const denom = (v1 - v2) * (u0 - u2) + (u2 - u1) * (v0 - v2);
      if (Math.abs(denom) < 1e-6) continue;

      for (let pv = minV; pv <= maxV; pv++) {
        for (let pu = minU; pu <= maxU; pu++) {
          const l0 = ((v1 - v2) * (pu - u2) + (u2 - u1) * (pv - v2)) / denom;
          const l1 = ((v2 - v0) * (pu - u2) + (u0 - u2) * (pv - v2)) / denom;
          const l2 = 1 - l0 - l1;
          if (l0 >= -0.02 && l1 >= -0.02 && l2 >= -0.02) {
            const d = l0 * d0 + l1 * d1 + l2 * d2;
            const idx = pv * res + pu;
            if (d > zbuf[idx]) {
              zbuf[idx] = d;
              idbuf[idx] = i;
            }
          }
        }
      }
    }

    // Pass 2: mark winning triangles (plus tiny coplanar trim tolerance of 0.12m)
    for (let k = 0; k < idbuf.length; k++) {
      if (idbuf[k] >= 0) visible[idbuf[k]] = 1;
    }
    for (let i = 0; i < allTris.length; i++) {
      if (visible[i]) continue;
      const tr = allTris[i];
      if (tr.nx * fx + tr.ny * fy + tr.nz * fz < 0.05) continue;
      const base = i * 3;
      const pu = Math.round((((projU[base] + projU[base + 1] + projU[base + 2]) / 3) - uMin) * su);
      const pv = Math.round((((projV[base] + projV[base + 1] + projV[base + 2]) / 3) - vMin) * sv);
      if (pu < 0 || pu >= res || pv < 0 || pv >= res) continue;
      const midD = (projD[base] + projD[base + 1] + projD[base + 2]) / 3;
      if (midD >= zbuf[pv * res + pu] - 0.12) {
        visible[i] = 1;
      }
    }
  }

  for (let i = 0; i < allTris.length; i++) {
    if (!visible[i]) continue;
    const tr = allTris[i];
    buckets[tr.bucketIdx].keptIndices.push(tr.i0, tr.i1, tr.i2);
  }

  for (const oldGeo of oldGeos) oldGeo.dispose();
  template.clear();

  // Compact each bucket to ONLY referenced vertices (true indexed paper shell) and merge by material
  const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
  for (let bi = 0; bi < buckets.length; bi++) {
    const b = buckets[bi];
    if (b.keptIndices.length === 0) continue;

    const remap = new Int32Array(b.origVerts).fill(-1);
    const outPos: number[] = [];
    const outNorm: number[] = [];
    const outUv: number[] = [];
    const outIdx: number[] = [];

    for (let k = 0; k < b.keptIndices.length; k++) {
      const oldVi = b.keptIndices[k];
      let newVi = remap[oldVi];
      if (newVi === -1) {
        newVi = outPos.length / 3;
        remap[oldVi] = newVi;
        outPos.push(b.pos[oldVi * 3], b.pos[oldVi * 3 + 1], b.pos[oldVi * 3 + 2]);
        outNorm.push(b.norm[oldVi * 3], b.norm[oldVi * 3 + 1], b.norm[oldVi * 3 + 2]);
        if (b.uv) {
          outUv.push(b.uv[oldVi * 2], b.uv[oldVi * 2 + 1]);
        }
      }
      outIdx.push(newVi);
    }

    const cleanGeo = new THREE.BufferGeometry();
    cleanGeo.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
    cleanGeo.setAttribute('normal', new THREE.Float32BufferAttribute(outNorm, 3));
    if (b.uv && outUv.length > 0) {
      cleanGeo.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
    }
    const vCnt = outPos.length / 3;
    cleanGeo.setIndex(
      vCnt <= 65535
        ? new THREE.Uint16BufferAttribute(outIdx, 1)
        : new THREE.Uint32BufferAttribute(outIdx, 1)
    );

    let list = byMat.get(b.mat);
    if (!list) {
      list = [];
      byMat.set(b.mat, list);
    }
    list.push(cleanGeo);
  }

  byMat.forEach((geos, mat) => {
    const allHaveUv = geos.every((geo) => Boolean(geo.getAttribute('uv')));
    if (!allHaveUv) {
      for (const geo of geos) geo.deleteAttribute('uv');
    }
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (geos.length > 1) {
      for (const geo of geos) geo.dispose();
    }
    if (!merged) return;
    merged.computeBoundingSphere();
    disposables.push(merged);

    const sm = mat as THREE.MeshStandardMaterial;
    const lowMat = new THREE.MeshLambertMaterial({
      color: sm.color ? sm.color.clone() : new THREE.Color(0xffffff),
      map: sm.map ?? null,
      transparent: sm.transparent ?? false,
      opacity: sm.opacity ?? 1,
      side: THREE.FrontSide,
    });
    if (sm.normalMap) sm.normalMap.dispose();
    if (sm.roughnessMap) sm.roughnessMap.dispose();
    if (sm.metalnessMap) sm.metalnessMap.dispose();
    if (sm.aoMap) sm.aoMap.dispose();
    sm.dispose();

    disposables.push(lowMat);
    if (lowMat.map) disposables.push(lowMat.map);

    const shellMesh = new THREE.Mesh(merged, lowMat);
    shellMesh.castShadow = false;
    shellMesh.receiveShadow = false;
    shellMesh.userData.isBuilding = true;
    template.add(shellMesh);
  });
}

/**
 * Loads public/modern_residential_building.glb once and places clones ONLY on
 * the selected 3–4 building lots (exact same map building count & orientation).
 */
export async function buildModernResidentialBuildings(
  world: ZoneWorldData,
  selectedIds: Set<number>,
  _shadowsEnabled: boolean,
  signal?: AbortSignal
): Promise<ModernBuildingsRig | null> {
  if (selectedIds.size === 0) return null;

  THREE.Cache.enabled = true;
  const loader = new GLTFLoader();
  let raw: THREE.Group;
  try {
    const gltf = await loader.loadAsync('/modern_residential_building.glb');
    if (signal?.aborted) return null;
    raw = gltf.scene;
  } catch (err) {
    console.warn('[Buildings] Failed to load /modern_residential_building.glb', err);
    return null;
  }

  const disposables: Array<{ dispose: () => void }> = [];

  // Normalize upright base template centered on X/Z with base flush at y = 0
  raw.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(raw);
  const rawSize = rawBox.getSize(new THREE.Vector3());
  const rawCenter = rawBox.getCenter(new THREE.Vector3());

  const template = new THREE.Group();
  raw.position.set(-rawCenter.x, -rawBox.min.y, -rawCenter.z);
  template.add(raw);
  template.updateMatrixWorld(true);

  const tplLen = Math.max(rawSize.x, rawSize.z, 1);
  const tplWid = Math.max(Math.min(rawSize.x, rawSize.z), 1);
  const rotateQuarter = rawSize.z > rawSize.x;

  stripInteriorToPaperShell(template, disposables);

  const root = new THREE.Group();
  let placed = 0;

  for (let i = 0; i < world.buildings.length; i++) {
    const b = world.buildings[i];
    if (!selectedIds.has(b.id)) continue;
    const metrics = measureBuildingFootprint(b);
    if (!metrics) continue;

    // Fit cleanly inside the existing OSM lot so it never juts into a road!
    const fitL = (metrics.len * 0.94) / tplLen;
    const fitW = (metrics.wid * 0.94) / tplWid;
    const scaleXZ = Math.min(fitL, fitW);
    const scaleY = Math.max(0.62, Math.min(1.05, scaleXZ * 1.15));

    const instance = placed === 0 ? template : template.clone(true);
    const holder = new THREE.Group();
    if (rotateQuarter) {
      instance.rotation.y = Math.PI / 2;
    }
    holder.add(instance);
    holder.scale.set(scaleXZ, scaleY, scaleXZ);
    holder.position.set(metrics.centerX, 0, metrics.centerZ);
    holder.rotation.y = -metrics.angle;
    root.add(holder);
    placed++;
  }

  return { root, count: placed, disposables };
}

export function disposeModernResidentialBuildings(
  rig: ModernBuildingsRig | null
): void {
  if (!rig) return;
  const seen = new Set<{ dispose: () => void }>();
  for (const d of rig.disposables) {
    if (!seen.has(d)) {
      seen.add(d);
      d.dispose();
    }
  }
}
