import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';

export type VehicleGlbKey =
  | 'hiace'
  | 'townace'
  | 'ambulance'
  | 'patrol_default'
  | 'patrol_black'
  | 'land_cruiser_black'
  | 'police_pickup'
  | 'bd_police_l200';

export interface VehicleGlbTemplates {
  models: Partial<Record<VehicleGlbKey, THREE.Group>>;
  disposables: Array<{ dispose: () => void }>;
}

interface GlbModelSpec {
  key: VehicleGlbKey;
  url: string;
  /** Target vehicle length in meters along local +X axis */
  targetLength: number;
  /** Y rotation needed so model nose points along +X (matching game heading=0) */
  rotY: number;
  /** Slight vertical tweak if wheels sink/float */
  yOffset?: number;
  /** Paint Land Cruiser body panels glossy obsidian black & clean flag plate */
  paintBlack?: boolean;
  /** Style Mitsubishi L200 double cab as an official Bangladesh Police patrol pickup */
  paintBdPolice?: boolean;
}

const GLB_SPECS: GlbModelSpec[] = [
  {
    key: 'hiace',
    url: '/2005_toyota_hiace.glb',
    targetLength: 5.15,
    rotY: 0, // chrome_grill verified at +X
  },
  {
    key: 'townace',
    url: '/2005_toyota_townace_gl.glb',
    targetLength: 4.75,
    rotY: Math.PI / 2, // headlights verified at +Z
  },
  {
    key: 'ambulance',
    url: '/toyota_hiace_ambulance.glb',
    targetLength: 5.45,
    rotY: 0, // sloped front hood verified at +X
  },
  {
    key: 'patrol_default',
    url: '/nissan_patrol_nismo.glb',
    targetLength: 5.35,
    rotY: Math.PI / 2, // sloped front hood verified at +Z
  },
  {
    key: 'land_cruiser_black',
    url: '/toyota_land_cruiser.glb',
    targetLength: 5.5,
    rotY: Math.PI / 2, // hood/lights/bumper_F verified at +Z
    paintBlack: true,
  },
  {
    key: 'police_pickup',
    url: '/dhaka_metropolitan_police__pickup_car.glb',
    targetLength: 5.45,
    rotY: 0, // Bull_Bar_5 & Headlights verified at +X, Canopy/Bed at -X
  },
  {
    key: 'bd_police_l200',
    url: '/bd_police_l200.glb',
    targetLength: 5.38,
    rotY: Math.PI / 2, // r_lights verified at -Z, front faces +Z
    paintBdPolice: true,
  },
];

// Wheel / LED matchers (tolerate Three.js dot sanitization in GLTFLoader names)
const HIACE_WHEEL_RE = /^Hiace_Wheel_\d+$/i;
const TOWNACE_WHEEL_NAMES = new Set([
  'Cylinder.003_0',
  'Cylinder.002_1',
  'Cylinder.001_2',
  'Cylinder_188',
  'Cylinder003_0',
  'Cylinder002_1',
  'Cylinder001_2',
]);
const AMBULANCE_WHEEL_RE = /^18in_4\.?smd(\.?\d+)?_\d+$/i;
const PATROL_WHEEL_RE = /^Patrol_Wheel_\d+$/i;
const LC_WHEEL_FRONT_RE = /^T_W[12]_\d+$/;
const LC_WHEEL_REAR_RE = /^T_W[34]_\d+$/;
const DMP_WHEEL_FRONT_NAMES = new Set(['Wheel_FL_59', 'Wheel_FR_62']);
const DMP_WHEEL_REAR_NAMES = new Set(['Wheel_RL_72', 'Wheel_RR_73']);
const L200_WHEEL_RE = /^L200_Wheel_(\d+)$/;
const L200_CALIPER_RE = /^L200_Caliper_(\d+)$/;

function isLightOrGlassMaterialName(name: string): boolean {
  return /glass|light|lamp|mirror|logo|brake|tyre|tire|wheel|rim|chrome|exhaust|interior|cabin|leather|dash|engine|susp|phong1|material\.001|material\.002/i.test(
    name
  );
}

/**
 * Generates a glossy obsidian-black canvas copy of a vehicle texture map:
 * neutral bright/white/silver painted body areas become deep metallic black while
 * preserving AO shading, panel seams, and colored lights/badges/red accents.
 */
function createBlackBodyTexture(
  sourceTex: THREE.Texture
): THREE.CanvasTexture | null {
  const img = sourceTex.image as
    | HTMLImageElement
    | HTMLCanvasElement
    | ImageBitmap
    | undefined;
  if (!img) return null;

  const w =
    (img as HTMLImageElement).naturalWidth || (img as HTMLCanvasElement).width || 0;
  const h =
    (img as HTMLImageElement).naturalHeight || (img as HTMLCanvasElement).height || 0;
  if (w <= 0 || h <= 0) return null;

  const maxSide = 512;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(img as CanvasImageSource, 0, 0, cw, ch);
    const imgData = ctx.getImageData(0, 0, cw, ch);
    const d = imgData.data;

    for (let i = 0; i < d.length; i += 4) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

      if (sat < 0.24 && lum > 0.24) {
        const shade = Math.round(14 + Math.pow(lum, 1.35) * 26);
        d[i] = shade;
        d[i + 1] = shade + 1;
        d[i + 2] = shade + 4;
      } else if (sat < 0.32 && lum > 0.55) {
        const shade = Math.round(20 + lum * 24);
        d[i] = shade;
        d[i + 1] = shade + 1;
        d[i + 2] = shade + 5;
      }
    }

    ctx.putImageData(imgData, 0, 0);
  } catch {
    return null;
  }

  const out = new THREE.CanvasTexture(canvas);
  out.colorSpace = THREE.SRGBColorSpace;
  out.flipY = sourceTex.flipY;
  out.wrapS = sourceTex.wrapS;
  out.wrapT = sourceTex.wrapT;
  out.needsUpdate = true;
  return out;
}

function applyGlossyBlackLandCruiser(
  root: THREE.Object3D,
  disposables: Array<{ dispose: () => void }>
): void {
  const blackPaintMat = new THREE.MeshStandardMaterial({
    color: 0x0b0d12,
    roughness: 0.22,
    metalness: 0.62,
    side: THREE.DoubleSide,
  });
  const cleanPlateMat = new THREE.MeshStandardMaterial({
    color: 0xf1f5f9,
    roughness: 0.36,
    metalness: 0.22,
    side: THREE.DoubleSide,
  });
  disposables.push(blackPaintMat, cleanPlateMat);

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    if (!mat) return;
    const mName = mat.name || '';
    const parentName = mesh.parent?.name || '';

    // Replace number plate flag face (Material.053 on Plane_105 / Plane.001_106)
    if (mName === 'Material.053' || /^(Plane_105|Plane\.001_106)/i.test(parentName)) {
      if (mName === 'Material.053') {
        mesh.material = cleanPlateMat;
        return;
      }
    }

    // Paint cream/off-white Land Cruiser body material glossy black
    if (mName === 'TMI_1350010001_044' && !isLightOrGlassMaterialName(parentName)) {
      mesh.material = blackPaintMat;
      return;
    }

    // Refine existing matte 'black' body panels to glossy obsidian metallic SUV paint
    if (mName === 'black') {
      const cloned = mat.clone();
      cloned.color.setHex(0x0c0e13);
      cloned.roughness = 0.22;
      cloned.metalness = 0.58;
      mesh.material = cloned;
      disposables.push(cloned);
    }
  });
}

function applyBangladeshPoliceL200Paint(
  root: THREE.Object3D,
  disposables: Array<{ dispose: () => void }>
): void {
  const policeNavyMat = new THREE.MeshStandardMaterial({
    color: 0x0b1f44, // authentic deep Bangladesh Police navy blue
    roughness: 0.22,
    metalness: 0.58,
    side: THREE.DoubleSide,
  });
  const cleanPlateMat = new THREE.MeshStandardMaterial({
    color: 0xf1f5f9,
    roughness: 0.36,
    metalness: 0.22,
    side: THREE.DoubleSide,
  });
  const darkTrimMat = new THREE.MeshStandardMaterial({
    color: 0x11151d,
    roughness: 0.62,
    metalness: 0.18,
    side: THREE.DoubleSide,
  });
  const tireMat = new THREE.MeshStandardMaterial({
    color: 0x16181c,
    roughness: 0.88,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const chromeMat = new THREE.MeshStandardMaterial({
    color: 0xd9e0ea,
    roughness: 0.18,
    metalness: 0.85,
    side: THREE.DoubleSide,
  });
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    roughness: 0.12,
    metalness: 0.45,
    transparent: true,
    opacity: 0.82,
    side: THREE.DoubleSide,
  });
  const redLightMat = new THREE.MeshStandardMaterial({
    color: 0xb91c1c,
    emissive: 0x7f1d1d,
    emissiveIntensity: 0.65,
    roughness: 0.2,
    side: THREE.DoubleSide,
  });
  disposables.push(
    policeNavyMat,
    cleanPlateMat,
    darkTrimMat,
    tireMat,
    chromeMat,
    glassMat,
    redLightMat
  );

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    const mName = (mat?.name || '').toLowerCase();

    if (mName === 'body') {
      mesh.material = policeNavyMat;
    } else if (mName === 'plate') {
      mesh.material = cleanPlateMat;
    } else if (mName === 'tire_mat1') {
      mesh.material = tireMat;
    } else if (mName === 'black' || mName === 'black_m' || mName === 'interior') {
      mesh.material = darkTrimMat;
    } else if (mName === 'chrome' || mName === 'silver' || mName === 'silver_d') {
      mesh.material = chromeMat;
    } else if (mName === 'glass' || mName === 'd_glass' || mName === 'o_glass') {
      mesh.material = glassMat;
    } else if (mName === 'r_lights' || mName === 'r_glass' || mName === 'brakes1') {
      mesh.material = redLightMat;
    } else if (mat) {
      mat.side = THREE.DoubleSide;
    }
  });
}

function createBdPoliceDoorDecalTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, 512, 128);
    // Navy pinstripe borders
    ctx.fillStyle = '#0b1f44';
    ctx.fillRect(0, 0, 512, 12);
    ctx.fillRect(0, 116, 512, 12);
    // Red/Blue Bangladesh Police accent bar
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(14, 18, 86, 92);
    ctx.fillStyle = '#1d4ed8';
    ctx.fillRect(412, 18, 86, 92);
    // Crisp bold POLICE label
    ctx.fillStyle = '#0b1f44';
    ctx.font = 'bold 62px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('POLICE', 256, 67);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Attaches a sleek roof lightbar (with animated BD_LED_Red / BD_LED_Blue nodes)
 * and crisp left/right white door stripe decals onto the normalized L200 (+X forward).
 */
function attachBdPoliceDetails(
  wrapper: THREE.Group,
  disposables: Array<{ dispose: () => void }>
): void {
  wrapper.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(wrapper.matrixWorld).invert();
  const v = new THREE.Vector3();
  const mLocal = new THREE.Matrix4();

  // Sample exact cab roof height & side flank width in vehicle-local space
  let roofMaxY = 1.65;
  let doorMaxZ = 0.92;
  let hasRoof = false;
  let hasDoor = false;

  wrapper.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const pos = mesh.geometry.attributes.position;
    if (!pos) return;
    mLocal.multiplyMatrices(invRoot, mesh.matrixWorld);
    const step = Math.max(1, Math.floor(pos.count / 350));
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mLocal);
      if (v.x > -0.25 && v.x < 0.72 && Math.abs(v.z) < 0.56) {
        if (!hasRoof || v.y > roofMaxY) {
          roofMaxY = v.y;
          hasRoof = true;
        }
      }
      if (v.x > -0.4 && v.x < 0.85 && v.y > 0.72 && v.y < 1.15) {
        const az = Math.abs(v.z);
        if (!hasDoor || az > doorMaxZ) {
          doorMaxZ = az;
          hasDoor = true;
        }
      }
    }
  });

  const barY = (hasRoof ? roofMaxY : 1.72) + 0.04;
  const barX = 0.3;

  // Lightbar base & mounting feet
  const housingMat = new THREE.MeshStandardMaterial({
    color: 0x111827,
    roughness: 0.42,
    metalness: 0.55,
  });
  const baseGeo = new THREE.BoxGeometry(0.28, 0.075, 1.18);
  const footGeo = new THREE.BoxGeometry(0.18, 0.08, 0.09);
  const centerBridgeGeo = new THREE.BoxGeometry(0.24, 0.09, 0.16);

  const ledGeo = new THREE.BoxGeometry(0.22, 0.085, 0.46);
  const ledRedMat = new THREE.MeshBasicMaterial({ color: 0xff2222 });
  const ledBlueMat = new THREE.MeshBasicMaterial({ color: 0x2563eb });

  const baseMesh = new THREE.Mesh(baseGeo, housingMat);
  baseMesh.position.set(barX, barY, 0);
  const footL = new THREE.Mesh(footGeo, housingMat);
  footL.position.set(barX, barY - 0.045, -0.48);
  const footR = new THREE.Mesh(footGeo, housingMat);
  footR.position.set(barX, barY - 0.045, 0.48);
  const centerBridge = new THREE.Mesh(centerBridgeGeo, housingMat);
  centerBridge.position.set(barX, barY + 0.04, 0);

  const ledRed = new THREE.Mesh(ledGeo, ledRedMat);
  ledRed.name = 'BD_LED_Red';
  ledRed.position.set(barX, barY + 0.04, -0.31);

  const ledBlue = new THREE.Mesh(ledGeo, ledBlueMat);
  ledBlue.name = 'BD_LED_Blue';
  ledBlue.position.set(barX, barY + 0.04, 0.31);

  wrapper.add(baseMesh, footL, footR, centerBridge, ledRed, ledBlue);

  // Side white "POLICE" door decals hugging left & right doors cleanly
  const decalTex = createBdPoliceDoorDecalTexture();
  const decalMat = new THREE.MeshBasicMaterial({
    map: decalTex,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const decalGeo = new THREE.PlaneGeometry(1.18, 0.25);
  const sideZ = (hasDoor ? doorMaxZ : 0.94) + 0.012;
  const decalY = 0.94;
  const decalX = 0.26;

  const decalRight = new THREE.Mesh(decalGeo, decalMat);
  decalRight.position.set(decalX, decalY, sideZ);

  const decalLeft = new THREE.Mesh(decalGeo, decalMat);
  decalLeft.position.set(decalX, decalY, -sideZ);
  decalLeft.rotation.y = Math.PI;

  wrapper.add(decalRight, decalLeft);

  disposables.push(
    housingMat,
    baseGeo,
    footGeo,
    centerBridgeGeo,
    ledGeo,
    ledRedMat,
    ledBlueMat,
    decalTex,
    decalMat,
    decalGeo
  );
}

function createVehicleContactAoResources(
  disposables: Array<{ dispose: () => void }>
): { geo: THREE.PlaneGeometry; mat: THREE.MeshBasicMaterial } {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(
    size * 0.5,
    size * 0.5,
    size * 0.14,
    size * 0.5,
    size * 0.5,
    size * 0.49
  );
  grad.addColorStop(0, 'rgba(6, 10, 18, 0.58)');
  grad.addColorStop(0.55, 'rgba(8, 12, 20, 0.32)');
  grad.addColorStop(1, 'rgba(8, 12, 20, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;

  const geo = new THREE.PlaneGeometry(1, 1);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
  disposables.push(tex, geo, mat);
  return { geo, mat };
}

function createBlackPatrolClone(
  defaultPatrol: THREE.Group,
  disposables: Array<{ dispose: () => void }>
): THREE.Group {
  const blackGroup = cloneSkeleton(defaultPatrol) as THREE.Group;
  const blackTexCache = new Map<THREE.Texture, THREE.CanvasTexture | null>();
  const matCache = new Map<THREE.Material, THREE.Material>();

  blackGroup.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    if (mesh.name === 'Vehicle_Contact_AO') return;

    const srcMat = mesh.material as THREE.MeshStandardMaterial;
    if (matCache.has(srcMat)) {
      mesh.material = matCache.get(srcMat)!;
      return;
    }

    const cloned = srcMat.clone();
    if (cloned.map) {
      let darkTex = blackTexCache.get(cloned.map);
      if (darkTex === undefined) {
        darkTex = createBlackBodyTexture(cloned.map);
        blackTexCache.set(cloned.map, darkTex);
        if (darkTex) disposables.push(darkTex);
      }
      if (darkTex) {
        cloned.map = darkTex;
      } else {
        cloned.color.setHex(0x16181f);
      }
    } else {
      cloned.color.setHex(0x101218);
    }
    cloned.roughness = Math.min(cloned.roughness ?? 0.35, 0.26);
    cloned.metalness = Math.max(cloned.metalness ?? 0.3, 0.52);
    cloned.needsUpdate = true;

    matCache.set(srcMat, cloned);
    disposables.push(cloned);
    mesh.material = cloned;
  });

  return blackGroup;
}

function buildSubGeometryFromTris(
  srcGeo: THREE.BufferGeometry,
  triVertexIndices: number[]
): THREE.BufferGeometry | null {
  if (triVertexIndices.length < 3) return null;
  const posAttr = srcGeo.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!posAttr) return null;
  const normAttr = srcGeo.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const uvAttr = srcGeo.getAttribute('uv') as THREE.BufferAttribute | undefined;

  const remap = new Int32Array(posAttr.count).fill(-1);
  const outPos: number[] = [];
  const outNorm: number[] = [];
  const outUv: number[] = [];
  const outIdx: number[] = [];

  for (let k = 0; k < triVertexIndices.length; k++) {
    const oldVi = triVertexIndices[k];
    let newVi = remap[oldVi];
    if (newVi === -1) {
      newVi = outPos.length / 3;
      remap[oldVi] = newVi;
      outPos.push(posAttr.getX(oldVi), posAttr.getY(oldVi), posAttr.getZ(oldVi));
      if (normAttr) {
        outNorm.push(normAttr.getX(oldVi), normAttr.getY(oldVi), normAttr.getZ(oldVi));
      }
      if (uvAttr) {
        outUv.push(uvAttr.getX(oldVi), uvAttr.getY(oldVi));
      }
    }
    outIdx.push(newVi);
  }

  const outGeo = new THREE.BufferGeometry();
  outGeo.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  if (normAttr && outNorm.length > 0) {
    outGeo.setAttribute('normal', new THREE.Float32BufferAttribute(outNorm, 3));
  } else {
    outGeo.computeVertexNormals();
  }
  if (uvAttr && outUv.length > 0) {
    outGeo.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  }
  const vCount = outPos.length / 3;
  outGeo.setIndex(
    vCount <= 65535
      ? new THREE.Uint16BufferAttribute(outIdx, 1)
      : new THREE.Uint32BufferAttribute(outIdx, 1)
  );
  outGeo.computeBoundingBox();
  outGeo.computeBoundingSphere();
  return outGeo;
}

/**
 * 2005_toyota_hiace.glb stores its 4 wheel meshes as SkinnedMeshes (Object_7/9/11/13)
 * while hiace_wheel.smd_* nodes are empty. Bake those 4 skinned wheel meshes into
 * clean static Mesh instances (Hiace_Wheel_0..3) so wrapWheelPivot can spin & steer them.
 */
function bakeHiaceSkinnedWheels(wrapper: THREE.Group): void {
  wrapper.updateMatrixWorld(true);
  const invWrapper = new THREE.Matrix4().copy(wrapper.matrixWorld).invert();
  const mLocal = new THREE.Matrix4();
  const v = new THREE.Vector3();
  const targets: THREE.SkinnedMesh[] = [];

  wrapper.traverse((obj) => {
    const sm = obj as THREE.SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.geometry) return;
    if (sm.skeleton) sm.skeleton.update();
    const pos = sm.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return;

    mLocal.multiplyMatrices(invWrapper, sm.matrixWorld);
    const box = new THREE.Box3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      sm.applyBoneTransform(i, v);
      v.applyMatrix4(mLocal);
      box.expandByPoint(v);
    }
    const sz = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(sz.x, sz.y, sz.z);
    if (maxDim < 0.95 && box.min.y < 0.16) {
      targets.push(sm);
    }
  });

  targets.forEach((sm, idx) => {
    const parent = sm.parent;
    if (!parent) return;
    const srcGeo = sm.geometry;
    const posAttr = srcGeo.getAttribute('position') as THREE.BufferAttribute;
    const normAttr = srcGeo.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const uvAttr = srcGeo.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const idxAttr = srcGeo.getIndex();

    const staticGeo = new THREE.BufferGeometry();
    const bakedPos = new Float32Array(posAttr.count * 3);
    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i);
      sm.applyBoneTransform(i, v);
      bakedPos[i * 3] = v.x;
      bakedPos[i * 3 + 1] = v.y;
      bakedPos[i * 3 + 2] = v.z;
    }
    staticGeo.setAttribute('position', new THREE.BufferAttribute(bakedPos, 3));
    if (normAttr) staticGeo.setAttribute('normal', normAttr.clone());
    else staticGeo.computeVertexNormals();
    if (uvAttr) staticGeo.setAttribute('uv', uvAttr.clone());
    if (idxAttr) staticGeo.setIndex(idxAttr.clone());
    staticGeo.computeBoundingBox();
    staticGeo.computeBoundingSphere();

    const staticMesh = new THREE.Mesh(staticGeo, sm.material);
    staticMesh.name = `Hiace_Wheel_${idx}`;
    staticMesh.position.copy(sm.position);
    staticMesh.quaternion.copy(sm.quaternion);
    staticMesh.scale.copy(sm.scale);
    staticMesh.castShadow = false;
    staticMesh.receiveShadow = false;

    parent.add(staticMesh);
    parent.remove(sm);
    srcGeo.dispose();
  });
}

/**
 * nissan_patrol_nismo.glb merges all 4 wheel rims, treads, sidewalls & caps into
 * Object_4 and Object_5. Split strictly those 4 wheel assemblies into Patrol_Wheel_0..3
 * groups while leaving body shell (Object_3) and wheel-well liners untouched.
 */
function splitNissanPatrolWheels(wrapper: THREE.Group): void {
  const wheelBoxes = [
    { xMin: 1.9, xMax: 7.0, yMin: 9.3, yMax: 23.4, zMin: -0.1, zMax: 13.85 },
    { xMin: 30.4, xMax: 35.6, yMin: 9.3, yMax: 23.4, zMin: -0.1, zMax: 13.85 },
    { xMin: 1.9, xMax: 7.0, yMin: 57.7, yMax: 71.8, zMin: -0.1, zMax: 13.85 },
    { xMin: 30.4, xMax: 35.6, yMin: 57.7, yMax: 71.8, zMin: -0.1, zMax: 13.85 },
  ];

  const srcMeshes: THREE.Mesh[] = [];
  wrapper.traverse((obj) => {
    const m = obj as THREE.Mesh;
    if (m.isMesh && (m.name === 'Object_4' || m.name === 'Object_5')) {
      srcMeshes.push(m);
    }
  });
  if (srcMeshes.length === 0) return;

  const anchorParent = srcMeshes[0].parent;
  if (!anchorParent) return;

  const wheelGroups = wheelBoxes.map((_, wIdx) => {
    const g = new THREE.Group();
    g.name = `Patrol_Wheel_${wIdx}`;
    anchorParent.add(g);
    return g;
  });

  for (const srcMesh of srcMeshes) {
    const srcGeo = srcMesh.geometry;
    const posAttr = srcGeo.getAttribute('position') as THREE.BufferAttribute | undefined;
    const idxAttr = srcGeo.getIndex();
    if (!posAttr || !idxAttr) continue;

    const wheelTris: number[][] = [[], [], [], []];
    const bodyTris: number[] = [];
    const triCount = Math.floor(idxAttr.count / 3);

    for (let t = 0; t < triCount; t++) {
      const i0 = idxAttr.getX(t * 3);
      const i1 = idxAttr.getX(t * 3 + 1);
      const i2 = idxAttr.getX(t * 3 + 2);
      const ids = [i0, i1, i2];

      let matchedWheel = -1;
      for (let w = 0; w < wheelBoxes.length; w++) {
        const b = wheelBoxes[w];
        let allIn = true;
        for (let k = 0; k < 3; k++) {
          const vi = ids[k];
          const px = posAttr.getX(vi);
          const py = posAttr.getY(vi);
          const pz = posAttr.getZ(vi);
          if (
            px < b.xMin || px > b.xMax ||
            py < b.yMin || py > b.yMax ||
            pz < b.zMin || pz > b.zMax
          ) {
            allIn = false;
            break;
          }
        }
        if (allIn) {
          matchedWheel = w;
          break;
        }
      }

      if (matchedWheel >= 0) {
        wheelTris[matchedWheel].push(i0, i1, i2);
      } else {
        bodyTris.push(i0, i1, i2);
      }
    }

    const bodyGeo = buildSubGeometryFromTris(srcGeo, bodyTris);
    if (bodyGeo) {
      srcMesh.geometry = bodyGeo;
    }

    for (let w = 0; w < wheelGroups.length; w++) {
      const wGeo = buildSubGeometryFromTris(srcGeo, wheelTris[w]);
      if (!wGeo) continue;
      const wMesh = new THREE.Mesh(wGeo, srcMesh.material);
      wMesh.position.copy(srcMesh.position);
      wMesh.quaternion.copy(srcMesh.quaternion);
      wMesh.scale.copy(srcMesh.scale);
      wMesh.castShadow = false;
      wMesh.receiveShadow = false;
      wheelGroups[w].add(wMesh);
    }

    if (bodyGeo) {
      srcGeo.dispose();
    }
  }
}

/**
 * bd_police_l200.glb stores each wheel across ~12 sibling nodes (tire, silver rim,
 * black spokes, chrome center cap, brake rotor, and caliper). Group all spinning
 * wheel components per corner into L200_Wheel_0..3 (and calipers into L200_Caliper_0..3)
 * while leaving the under-bed spare tire stationary.
 */
function groupBdPoliceL200Wheels(wrapper: THREE.Group): void {
  wrapper.updateMatrixWorld(true);
  const invWrapper = new THREE.Matrix4().copy(wrapper.matrixWorld).invert();
  const mLocal = new THREE.Matrix4();
  const v = new THREE.Vector3();

  const hasAncestorMatching = (obj: THREE.Object3D, re: RegExp): boolean => {
    let cur: THREE.Object3D | null = obj;
    while (cur && cur !== wrapper) {
      if (re.test(cur.name || '')) return true;
      cur = cur.parent;
    }
    return false;
  };

  interface MeshBoxInfo {
    mesh: THREE.Mesh;
    center: THREE.Vector3;
    maxDim: number;
    isCaliper: boolean;
  }

  const allInfos: MeshBoxInfo[] = [];
  const groundTires: MeshBoxInfo[] = [];

  wrapper.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    if (mesh.name === 'Vehicle_Contact_AO' || /^BD_LED_/i.test(mesh.name || '')) return;
    const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return;

    mLocal.multiplyMatrices(invWrapper, mesh.matrixWorld);
    const box = new THREE.Box3();
    const step = Math.max(1, Math.floor(pos.count / 120));
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mLocal);
      box.expandByPoint(v);
    }
    const sz = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(sz.x, sz.y, sz.z);
    const info: MeshBoxInfo = {
      mesh,
      center,
      maxDim,
      isCaliper: hasAncestorMatching(mesh, /silver_d/i),
    };
    allInfos.push(info);

    // Match ONLY the 4 ground tires (exclude spare tire tire_mat1_04_148 under rear bed)
    if (
      hasAncestorMatching(mesh, /tire_mat1_0[1235]/i) &&
      maxDim > 0.5 &&
      maxDim < 1.15 &&
      box.min.y < 0.2
    ) {
      groundTires.push(info);
    }
  });

  if (groundTires.length === 0) return;

  const assigned = new Set<THREE.Mesh>();
  const relMat = new THREE.Matrix4();

  groundTires.forEach((tireInfo, wIdx) => {
    const wheelGroup = new THREE.Group();
    wheelGroup.name = `L200_Wheel_${wIdx}`;
    wrapper.add(wheelGroup);

    const caliperGroup = new THREE.Group();
    caliperGroup.name = `L200_Caliper_${wIdx}`;
    wrapper.add(caliperGroup);

    for (const item of allInfos) {
      if (assigned.has(item.mesh) || item.maxDim > 0.96) continue;
      if (item.center.distanceTo(tireInfo.center) > 0.54) continue;
      assigned.add(item.mesh);

      relMat.multiplyMatrices(invWrapper, item.mesh.matrixWorld);
      item.mesh.parent?.remove(item.mesh);
      item.mesh.matrixAutoUpdate = true;
      relMat.decompose(item.mesh.position, item.mesh.quaternion, item.mesh.scale);

      if (item.isCaliper) {
        caliperGroup.add(item.mesh);
      } else {
        wheelGroup.add(item.mesh);
      }
    }
  });
}

function normalizeVehicleModel(
  raw: THREE.Group,
  spec: GlbModelSpec,
  contactAo: { geo: THREE.PlaneGeometry; mat: THREE.MeshBasicMaterial },
  disposables: Array<{ dispose: () => void }>
): THREE.Group {
  if (spec.paintBlack) {
    applyGlossyBlackLandCruiser(raw, disposables);
  }
  if (spec.paintBdPolice) {
    applyBangladeshPoliceL200Paint(raw, disposables);
  }

  // Rotate so vehicle nose points along +X
  const rotated = new THREE.Group();
  raw.rotation.y = spec.rotY;
  rotated.add(raw);
  rotated.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(rotated);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());

  const lengthAxis = Math.max(size.x, 0.01);
  const uniformScale = spec.targetLength / lengthAxis;

  const wrapper = new THREE.Group();
  rotated.scale.setScalar(uniformScale);
  rotated.position.set(
    -center.x * uniformScale,
    -box.min.y * uniformScale + (spec.yOffset ?? 0),
    -center.z * uniformScale
  );
  wrapper.add(rotated);
  wrapper.updateMatrixWorld(true);

  if (spec.paintBdPolice) {
    attachBdPoliceDetails(wrapper, disposables);
  }

  if (spec.key === 'hiace') {
    bakeHiaceSkinnedWheels(wrapper);
  } else if (spec.key === 'patrol_default') {
    splitNissanPatrolWheels(wrapper);
  } else if (spec.key === 'bd_police_l200') {
    groupBdPoliceL200Wheels(wrapper);
  }

  // Collect original geometries & textures for disposal on cleanup, keeping original mesh & skeleton hierarchy intact
  wrapper.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    if (mesh.geometry) disposables.push(mesh.geometry);
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!m) continue;
      disposables.push(m);
      const sm = m as THREE.MeshStandardMaterial;
      if (sm.map) disposables.push(sm.map);
      if (sm.normalMap) disposables.push(sm.normalMap);
      if (sm.roughnessMap) disposables.push(sm.roughnessMap);
      if (sm.metalnessMap) disposables.push(sm.metalnessMap);
    }
  });

  // Ground-contact Ambient Occlusion decal strictly under chassis/tires on road surface
  const aoMesh = new THREE.Mesh(contactAo.geo, contactAo.mat);
  aoMesh.name = 'Vehicle_Contact_AO';
  aoMesh.position.set(0, -0.008, 0);
  aoMesh.scale.set(
    spec.targetLength * 1.12,
    1,
    Math.max(1.85, size.z * uniformScale * 1.24)
  );
  wrapper.add(aoMesh);

  return wrapper;
}

/**
 * Loads all full-quality vehicle GLB models from /public/, styles the Bangladesh
 * Police L200 double-cab, and builds a glossy black VIP escort Patrol clone.
 */
export async function loadVehicleGlbTemplates(
  signal?: AbortSignal
): Promise<VehicleGlbTemplates> {
  THREE.Cache.enabled = true;
  const loader = new GLTFLoader();
  const models: Partial<Record<VehicleGlbKey, THREE.Group>> = {};
  const disposables: Array<{ dispose: () => void }> = [];
  const contactAo = createVehicleContactAoResources(disposables);

  await Promise.all(
    GLB_SPECS.map(async (spec) => {
      try {
        const gltf = await loader.loadAsync(spec.url);
        if (signal?.aborted) return;
        const normalized = normalizeVehicleModel(
          gltf.scene,
          spec,
          contactAo,
          disposables
        );
        models[spec.key] = normalized;
      } catch (err) {
        console.warn(`[Vehicles] Failed to load ${spec.url}`, err);
      }
    })
  );

  // Build glossy obsidian-black VIP escort clone of the Nissan Patrol Nismo
  if (models.patrol_default && !signal?.aborted) {
    models.patrol_black = createBlackPatrolClone(
      models.patrol_default,
      disposables
    );
  }

  return { models, disposables };
}

export interface InstantiatedGlbVehicle {
  root: THREE.Group;
  frontWheelHubs: THREE.Group[];
  wheelMeshes: THREE.Group[];
  ledBlueNode?: THREE.Object3D;
  ledRedNode?: THREE.Object3D;
}

/**
 * Re-parents a wheel Object3D into concentric steering (Y) + spin (Z) pivot
 * groups placed at its exact center in vehicle-local (+X forward, +Y up) space.
 * For front wheels with a baked steering turn in the GLB, sweeps ±35° around Y
 * and automatically locks in whichever angle gives the straightest narrow Z profile.
 */
function wrapWheelPivot(
  modelRoot: THREE.Group,
  wheelObj: THREE.Object3D,
  isFront: boolean | 'auto',
  straightenFront: boolean
): { steerHub: THREE.Group; spinHub: THREE.Group; detectedFront: boolean } | null {
  modelRoot.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(modelRoot.matrixWorld).invert();

  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  const mLocal = new THREE.Matrix4();
  const samples: THREE.Vector3[] = [];
  wheelObj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const pos = mesh.geometry.attributes.position;
    if (!pos) return;
    mLocal.multiplyMatrices(invRoot, mesh.matrixWorld);
    const step = Math.max(1, Math.floor(pos.count / 100));
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mLocal);
      box.expandByPoint(v);
      samples.push(v.clone());
    }
  });
  if (samples.length === 0 || box.isEmpty()) return null;

  const center = box.getCenter(new THREE.Vector3());
  const detectedFront = isFront === 'auto' ? center.x > 0 : isFront;

  let alignAngle = 0;
  if (detectedFront && straightenFront) {
    const zSpanForAngle = (ang: number): number => {
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < samples.length; i++) {
        const dx = samples[i].x - center.x;
        const dz = samples[i].z - center.z;
        const rz = -dx * s + dz * c;
        if (rz < minZ) minZ = rz;
        if (rz > maxZ) maxZ = rz;
      }
      return maxZ - minZ;
    };

    let bestA = 0;
    let bestSpan = zSpanForAngle(0);
    for (let deg = -35; deg <= 35; deg += 1) {
      const a = (deg * Math.PI) / 180;
      const sp = zSpanForAngle(a);
      if (sp < bestSpan) {
        bestSpan = sp;
        bestA = a;
      }
    }
    alignAngle = bestA;
  }

  const steerHub = new THREE.Group();
  steerHub.position.copy(center);
  const spinHub = new THREE.Group();
  const alignGroup = new THREE.Group();
  alignGroup.rotation.y = alignAngle;

  const wheelToRoot = new THREE.Matrix4().multiplyMatrices(
    invRoot,
    wheelObj.matrixWorld
  );
  const shiftBack = new THREE.Matrix4().makeTranslation(
    -center.x,
    -center.y,
    -center.z
  );
  const relMat = new THREE.Matrix4().multiplyMatrices(shiftBack, wheelToRoot);

  wheelObj.parent?.remove(wheelObj);
  wheelObj.matrixAutoUpdate = true;
  relMat.decompose(wheelObj.position, wheelObj.quaternion, wheelObj.scale);

  alignGroup.add(wheelObj);
  spinHub.add(alignGroup);
  steerHub.add(spinHub);
  modelRoot.add(steerHub);

  return { steerHub, spinHub, detectedFront };
}

/**
 * Clones a normalized vehicle template while sharing BufferGeometry & Material
 * references so traffic stays fast and memory-friendly on low-end GPUs.
 */
export function instantiateVehicleTemplate(template: THREE.Group): THREE.Group {
  return cloneSkeleton(template) as THREE.Group;
}

/**
 * Clones a normalized GLB vehicle AND rigs live steering (Y) + spinning (Z) wheel
 * pivots plus flashing lightbar LED nodes for EVERY supported GLB vehicle.
 */
export function instantiateVehicleWithWheels(
  template: THREE.Group,
  key: VehicleGlbKey
): InstantiatedGlbVehicle {
  const model = cloneSkeleton(template) as THREE.Group;
  const frontWheelHubs: THREE.Group[] = [];
  const wheelMeshes: THREE.Group[] = [];
  let ledBlueNode: THREE.Object3D | undefined;
  let ledRedNode: THREE.Object3D | undefined;

  const wheels: Array<{
    obj: THREE.Object3D;
    isFront: boolean | 'auto';
    straighten: boolean;
    caliperKey?: string;
  }> = [];
  const l200Calipers = new Map<string, THREE.Object3D>();

  model.traverse((obj) => {
    const name = obj.name || '';
    if (!name) return;

    if (key === 'land_cruiser_black') {
      if (LC_WHEEL_FRONT_RE.test(name)) {
        wheels.push({ obj, isFront: true, straighten: true });
      } else if (LC_WHEEL_REAR_RE.test(name)) {
        wheels.push({ obj, isFront: false, straighten: false });
      }
    } else if (key === 'police_pickup') {
      if (DMP_WHEEL_FRONT_NAMES.has(name)) {
        wheels.push({ obj, isFront: true, straighten: false });
      } else if (DMP_WHEEL_REAR_NAMES.has(name)) {
        wheels.push({ obj, isFront: false, straighten: false });
      } else if (name === 'LED_Blue_On_46') {
        ledBlueNode = obj;
      } else if (name === 'LED_Red_On_47') {
        ledRedNode = obj;
      }
    } else if (key === 'bd_police_l200') {
      const wheelMatch = L200_WHEEL_RE.exec(name);
      const caliperMatch = L200_CALIPER_RE.exec(name);
      if (wheelMatch) {
        wheels.push({ obj, isFront: 'auto', straighten: false, caliperKey: wheelMatch[1] });
      } else if (caliperMatch) {
        l200Calipers.set(caliperMatch[1], obj);
      } else if (name === 'BD_LED_Blue') {
        ledBlueNode = obj;
      } else if (name === 'BD_LED_Red') {
        ledRedNode = obj;
      }
    } else if (key === 'hiace') {
      if (HIACE_WHEEL_RE.test(name)) {
        wheels.push({ obj, isFront: 'auto', straighten: false });
      }
    } else if (key === 'townace') {
      if (TOWNACE_WHEEL_NAMES.has(name)) {
        wheels.push({ obj, isFront: 'auto', straighten: false });
      }
    } else if (key === 'ambulance') {
      if (AMBULANCE_WHEEL_RE.test(name)) {
        wheels.push({ obj, isFront: 'auto', straighten: false });
      }
    } else if (key === 'patrol_default' || key === 'patrol_black') {
      if (PATROL_WHEEL_RE.test(name)) {
        wheels.push({ obj, isFront: 'auto', straighten: false });
      }
    }
  });

  for (const w of wheels) {
    const rigged = wrapWheelPivot(model, w.obj, w.isFront, w.straighten);
    if (rigged) {
      wheelMeshes.push(rigged.spinHub);
      if (rigged.detectedFront) frontWheelHubs.push(rigged.steerHub);
      if (w.caliperKey) {
        const caliper = l200Calipers.get(w.caliperKey);
        if (caliper && caliper.children.length > 0) {
          caliper.parent?.remove(caliper);
          caliper.position.sub(rigged.steerHub.position);
          rigged.steerHub.add(caliper);
        }
      }
    }
  }

  return { root: model, frontWheelHubs, wheelMeshes, ledBlueNode, ledRedNode };
}

export function disposeVehicleGlbTemplates(
  templates: VehicleGlbTemplates | null
): void {
  if (!templates) return;
  const seen = new Set<{ dispose: () => void }>();
  for (const d of templates.disposables) {
    if (!seen.has(d)) {
      seen.add(d);
      d.dispose();
    }
  }
}
