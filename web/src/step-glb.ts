/**
 * Zero-dependency glTF 2.0 binary (GLB) mesh extractor for stepwright CAD output.
 * Flattens the assembly scene graph into a single centred/normalised VBO with
 * smooth surface normals, millimetre bounding-box dimensions, and optional
 * per-part RGB colours.
 */

export interface ExtractedStepMesh {
  /** Interleaved [px, py, pz, nx, ny, nz] * 3 * triangles, centred & normalised. */
  vertices: Float32Array;
  /** Optional [r, g, b, useCustom] * 3 * triangles (4 bytes/vertex). */
  colors?: Uint8Array;
  triangles: number;
  size: [number, number, number];
  normHeight: number;
  solids: number;
  instances: number;
}

interface GltfNode {
  matrix?: number[];
  mesh?: number;
  children?: number[];
}

interface GltfPrimitive {
  attributes: { POSITION?: number; NORMAL?: number };
  indices?: number;
  material?: number;
}

interface GltfMesh {
  primitives?: GltfPrimitive[];
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
}

interface GltfBufferView {
  byteOffset?: number;
  byteLength: number;
}

interface GltfMaterial {
  pbrMetallicRoughness?: {
    baseColorFactor?: [number, number, number, number];
  };
}

interface GltfDoc {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  materials?: GltfMaterial[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
}

interface StepwrightInfo {
  solids?: number;
  bodies?: number;
  instances?: number;
}

const IDENTITY_MAT4 = new Float64Array([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);

function mulMat4(a: Float64Array, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const b0 = b[c],
      b1 = b[c + 1],
      b2 = b[c + 2],
      b3 = b[c + 3];
    out[c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function isStepwrightDefaultColor(
  c: [number, number, number, number],
): boolean {
  return (
    Math.abs(c[0] - 0.72) < 2.5e-3 &&
    Math.abs(c[1] - 0.74) < 2.5e-3 &&
    Math.abs(c[2] - 0.77) < 2.5e-3
  );
}

function clampByte(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1) return 255;
  return Math.round(v * 255);
}

export function extractStepGlbMesh(
  glb: Uint8Array,
  infoJson?: string,
): ExtractedStepMesh {
  let solids = 0;
  let metaInstances = 0;
  if (infoJson) {
    try {
      const parsed = JSON.parse(infoJson) as StepwrightInfo;
      solids = Number(parsed.solids ?? parsed.bodies ?? 0) || 0;
      metaInstances = Number(parsed.instances ?? 0) || 0;
    } catch {
      // Ignore malformed optional metadata JSON.
    }
  }

  if (glb.byteLength < 20) {
    throw new Error("Invalid GLB container");
  }
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(4, true) !== 2) {
    throw new Error("Unsupported GLB header");
  }
  const jsonLen = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > glb.byteLength) {
    throw new Error("Invalid GLB JSON chunk");
  }
  const doc = JSON.parse(
    new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)),
  ) as GltfDoc;

  const binHeader = 20 + jsonLen;
  let binOffset = 0;
  let binLength = 0;
  if (binHeader + 8 <= glb.byteLength) {
    binLength = dv.getUint32(binHeader, true);
    if (
      dv.getUint32(binHeader + 4, true) === 0x004e4942 &&
      binHeader + 8 + binLength <= glb.byteLength
    ) {
      binOffset = binHeader + 8;
    }
  }

  const nodes = doc.nodes ?? [];
  const meshes = doc.meshes ?? [];
  const accessors = doc.accessors ?? [];
  const bufferViews = doc.bufferViews ?? [];
  const materials = doc.materials ?? [];

  if (!meshes.length || binLength === 0) {
    return {
      vertices: new Float32Array(0),
      triangles: 0,
      size: [0, 0, 0],
      normHeight: 0,
      solids,
      instances: metaInstances,
    };
  }

  const placed: { meshIndex: number; mat: Float64Array }[] = [];
  const visit = (nodeIdx: number, parentMat: Float64Array, depth: number) => {
    if (depth > 64 || nodeIdx < 0 || nodeIdx >= nodes.length) return;
    const node = nodes[nodeIdx];
    const worldMat =
      node.matrix && node.matrix.length === 16
        ? mulMat4(parentMat, node.matrix)
        : parentMat;
    if (
      typeof node.mesh === "number" &&
      node.mesh >= 0 &&
      node.mesh < meshes.length
    ) {
      placed.push({ meshIndex: node.mesh, mat: worldMat });
    }
    if (node.children) {
      for (const child of node.children) visit(child, worldMat, depth + 1);
    }
  };

  const sceneIdx = doc.scene ?? 0;
  const rootNodes = doc.scenes?.[sceneIdx]?.nodes ?? [];
  for (const r of rootNodes) visit(r, IDENTITY_MAT4, 0);

  const readFloat32Accessor = (
    idx: number | undefined,
  ): Float32Array | null => {
    if (idx === undefined || idx < 0 || idx >= accessors.length) return null;
    const acc = accessors[idx];
    if (acc.componentType !== 5126 || acc.bufferView === undefined) return null;
    const bv = bufferViews[acc.bufferView];
    if (!bv) return null;
    const comps = acc.type === "VEC3" ? 3 : acc.type === "VEC2" ? 2 : 1;
    const byteOff =
      glb.byteOffset + binOffset + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const len = acc.count * comps;
    if (byteOff + len * 4 > glb.byteOffset + binOffset + binLength) return null;
    if ((byteOff & 3) === 0) {
      return new Float32Array(glb.buffer, byteOff, len);
    }
    const copy = new Uint8Array(len * 4);
    copy.set(new Uint8Array(glb.buffer, byteOff, len * 4));
    return new Float32Array(copy.buffer);
  };

  const readIndexAccessor = (
    idx: number | undefined,
  ): Uint32Array | Uint16Array | null => {
    if (idx === undefined || idx < 0 || idx >= accessors.length) return null;
    const acc = accessors[idx];
    if (acc.bufferView === undefined) return null;
    const bv = bufferViews[acc.bufferView];
    if (!bv) return null;
    const byteOff =
      glb.byteOffset + binOffset + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    if (acc.componentType === 5125) {
      if (byteOff + acc.count * 4 > glb.byteOffset + binOffset + binLength)
        return null;
      if ((byteOff & 3) === 0) {
        return new Uint32Array(glb.buffer, byteOff, acc.count);
      }
      const copy = new Uint8Array(acc.count * 4);
      copy.set(new Uint8Array(glb.buffer, byteOff, acc.count * 4));
      return new Uint32Array(copy.buffer);
    }
    if (acc.componentType === 5123) {
      if (byteOff + acc.count * 2 > glb.byteOffset + binOffset + binLength)
        return null;
      if ((byteOff & 1) === 0) {
        return new Uint16Array(glb.buffer, byteOff, acc.count);
      }
      const copy = new Uint8Array(acc.count * 2);
      copy.set(new Uint8Array(glb.buffer, byteOff, acc.count * 2));
      return new Uint16Array(copy.buffer);
    }
    return null;
  };

  interface DecodedPrim {
    pos: Float32Array;
    nrm: Float32Array | null;
    idx: Uint32Array | Uint16Array;
    triCount: number;
    rgba: [number, number, number, number];
    customColor: boolean;
  }

  const meshCache = new Map<number, DecodedPrim[]>();
  const getDecodedMesh = (mi: number): DecodedPrim[] => {
    const cached = meshCache.get(mi);
    if (cached) return cached;
    const out: DecodedPrim[] = [];
    for (const prim of meshes[mi]?.primitives ?? []) {
      const pos = readFloat32Accessor(prim.attributes.POSITION);
      const idx = readIndexAccessor(prim.indices);
      if (!pos || !idx || idx.length < 3) continue;
      const nrm = readFloat32Accessor(prim.attributes.NORMAL);
      const factor: [number, number, number, number] = (prim.material !==
      undefined
        ? materials[prim.material]?.pbrMetallicRoughness?.baseColorFactor
        : undefined) ?? [0.72, 0.74, 0.77, 1];
      const custom = !isStepwrightDefaultColor(factor);
      out.push({
        pos,
        nrm: nrm && nrm.length === pos.length ? nrm : null,
        idx,
        triCount: Math.floor(idx.length / 3),
        rgba: [
          clampByte(factor[0]),
          clampByte(factor[1]),
          clampByte(factor[2]),
          custom ? 255 : 0,
        ],
        customColor: custom,
      });
    }
    meshCache.set(mi, out);
    return out;
  };

  let totalTris = 0;
  let hasAnyCustomColor = false;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  // Pass 1: compute exact world-space bounding box (in metres, Y-up) and total triangles.
  for (const inst of placed) {
    const m = inst.mat;
    const prims = getDecodedMesh(inst.meshIndex);
    for (const prim of prims) {
      totalTris += prim.triCount;
      if (prim.customColor) hasAnyCustomColor = true;
      const pos = prim.pos;
      const idx = prim.idx;
      const nIdx = prim.triCount * 3;
      for (let k = 0; k < nIdx; k++) {
        const vi = idx[k] * 3;
        const px = pos[vi],
          py = pos[vi + 1],
          pz = pos[vi + 2];
        const wx = m[0] * px + m[4] * py + m[8] * pz + m[12];
        const wy = m[1] * px + m[5] * py + m[9] * pz + m[13];
        const wz = m[2] * px + m[6] * py + m[10] * pz + m[14];
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;
      }
    }
  }

  if (totalTris === 0 || !Number.isFinite(minX)) {
    return {
      vertices: new Float32Array(0),
      triangles: 0,
      size: [0, 0, 0],
      normHeight: 0,
      solids,
      instances: metaInstances || placed.length,
    };
  }

  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  const maxExtent = Math.max(dx, dy, dz, 1e-9);
  const scale = 2.0 / maxExtent;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const baseY = minY;

  const vertices = new Float32Array(totalTris * 18);
  const colors = hasAnyCustomColor ? new Uint8Array(totalTris * 12) : undefined;
  let vPtr = 0;
  let cPtr = 0;

  // Pass 2: emit normalised positions, cofactor-transformed smooth normals, and colours.
  for (const inst of placed) {
    const m = inst.mat;
    // Cofactor matrix C = det(A) * (A^-1)^T for upper-left 3x3 column-major block A.
    const a0x = m[0],
      a0y = m[1],
      a0z = m[2];
    const a1x = m[4],
      a1y = m[5],
      a1z = m[6];
    const a2x = m[8],
      a2y = m[9],
      a2z = m[10];

    const c0x = a1y * a2z - a1z * a2y;
    const c0y = a1z * a2x - a1x * a2z;
    const c0z = a1x * a2y - a1y * a2x;

    const c1x = a2y * a0z - a2z * a0y;
    const c1y = a2z * a0x - a2x * a0z;
    const c1z = a2x * a0y - a2y * a0x;

    const c2x = a0y * a1z - a0z * a1y;
    const c2y = a0z * a1x - a0x * a1z;
    const c2z = a0x * a1y - a0y * a1x;

    const det = a0x * c0x + a0y * c0y + a0z * c0z;
    const flip = det < 0;
    const nSign = flip ? -1 : 1;

    for (const prim of getDecodedMesh(inst.meshIndex)) {
      const pos = prim.pos;
      const nrm = prim.nrm;
      const idx = prim.idx;
      const [cr, cg, cb, ca] = prim.rgba;

      for (let t = 0; t < prim.triCount; t++) {
        const i0 = idx[t * 3];
        const i1 = flip ? idx[t * 3 + 2] : idx[t * 3 + 1];
        const i2 = flip ? idx[t * 3 + 1] : idx[t * 3 + 2];

        const p0 = i0 * 3,
          p1 = i1 * 3,
          p2 = i2 * 3;
        const x0 =
          (m[0] * pos[p0] +
            m[4] * pos[p0 + 1] +
            m[8] * pos[p0 + 2] +
            m[12] -
            cx) *
          scale;
        const y0 =
          (m[1] * pos[p0] +
            m[5] * pos[p0 + 1] +
            m[9] * pos[p0 + 2] +
            m[13] -
            baseY) *
          scale;
        const z0 =
          (m[2] * pos[p0] +
            m[6] * pos[p0 + 1] +
            m[10] * pos[p0 + 2] +
            m[14] -
            cz) *
          scale;

        const x1 =
          (m[0] * pos[p1] +
            m[4] * pos[p1 + 1] +
            m[8] * pos[p1 + 2] +
            m[12] -
            cx) *
          scale;
        const y1 =
          (m[1] * pos[p1] +
            m[5] * pos[p1 + 1] +
            m[9] * pos[p1 + 2] +
            m[13] -
            baseY) *
          scale;
        const z1 =
          (m[2] * pos[p1] +
            m[6] * pos[p1 + 1] +
            m[10] * pos[p1 + 2] +
            m[14] -
            cz) *
          scale;

        const x2 =
          (m[0] * pos[p2] +
            m[4] * pos[p2 + 1] +
            m[8] * pos[p2 + 2] +
            m[12] -
            cx) *
          scale;
        const y2 =
          (m[1] * pos[p2] +
            m[5] * pos[p2 + 1] +
            m[9] * pos[p2 + 2] +
            m[13] -
            baseY) *
          scale;
        const z2 =
          (m[2] * pos[p2] +
            m[6] * pos[p2 + 1] +
            m[10] * pos[p2 + 2] +
            m[14] -
            cz) *
          scale;

        let fnx = 0,
          fny = 1,
          fnz = 0;
        if (!nrm) {
          const ux = x1 - x0,
            uy = y1 - y0,
            uz = z1 - z0;
          const vx = x2 - x0,
            vy = y2 - y0,
            vz = z2 - z0;
          fnx = uy * vz - uz * vy;
          fny = uz * vx - ux * vz;
          fnz = ux * vy - uy * vx;
          const inv = 1 / (Math.hypot(fnx, fny, fnz) || 1);
          fnx *= inv;
          fny *= inv;
          fnz *= inv;
        }

        const writeVert = (vx: number, vy: number, vz: number, ni: number) => {
          vertices[vPtr++] = vx;
          vertices[vPtr++] = vy;
          vertices[vPtr++] = vz;
          if (nrm) {
            const lx = nrm[ni],
              ly = nrm[ni + 1],
              lz = nrm[ni + 2];
            let wx = (c0x * lx + c1x * ly + c2x * lz) * nSign;
            let wy = (c0y * lx + c1y * ly + c2y * lz) * nSign;
            let wz = (c0z * lx + c1z * ly + c2z * lz) * nSign;
            const inv = 1 / (Math.hypot(wx, wy, wz) || 1);
            wx *= inv;
            wy *= inv;
            wz *= inv;
            vertices[vPtr++] = wx;
            vertices[vPtr++] = wy;
            vertices[vPtr++] = wz;
          } else {
            vertices[vPtr++] = fnx;
            vertices[vPtr++] = fny;
            vertices[vPtr++] = fnz;
          }
          if (colors) {
            colors[cPtr++] = cr;
            colors[cPtr++] = cg;
            colors[cPtr++] = cb;
            colors[cPtr++] = ca;
          }
        };

        writeVert(x0, y0, z0, p0);
        writeVert(x1, y1, z1, p1);
        writeVert(x2, y2, z2, p2);
      }
    }
  }

  // stepwright GLB coordinates are in metres; convert size back to millimetres.
  return {
    vertices,
    colors,
    triangles: totalTris,
    size: [dx * 1000, dy * 1000, dz * 1000],
    normHeight: dy * scale,
    solids,
    instances: metaInstances || placed.length,
  };
}
