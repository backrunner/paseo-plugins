import { base64ToBytes } from './media';

export type ModelFormat = 'glb' | 'gltf' | 'stl' | 'obj' | 'ply';
export type ModelPrimitiveMode = 'triangles' | 'lines' | 'points';
export type ModelParseErrorCode =
  | 'invalid'
  | 'empty'
  | 'unsupported-compression'
  | 'external-resources'
  | 'too-complex';

export class ModelParseError extends Error {
  readonly code: ModelParseErrorCode;
  constructor(code: ModelParseErrorCode, message: string) {
    super(message);
    this.name = 'ModelParseError';
    this.code = code;
  }
}

export interface ModelTexture {
  mimeType: string;
  bytes: Uint8Array;
}

export interface ModelMesh {
  mode: ModelPrimitiveMode;
  positions: Float32Array;
  normals: Float32Array | null;
  uvs: Float32Array | null;
  colors: Float32Array | null;
  indices: Uint32Array | null;
  baseColor: [number, number, number, number];
  emissive: [number, number, number];
  metallic: number;
  roughness: number;
  doubleSided: boolean;
  alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
  alphaCutoff: number;
  textureIndex: number | null;
}

export interface ModelBounds {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  radius: number;
}

export interface ModelStats {
  meshes: number;
  vertices: number;
  triangles: number;
  points: number;
  lines: number;
}

export interface ModelScene {
  format: ModelFormat;
  meshes: ModelMesh[];
  textures: ModelTexture[];
  bounds: ModelBounds;
  stats: ModelStats;
  warnings: string[];
}

const MAX_VERTICES = 5_000_000;
const MAX_INDICES = 15_000_000;
const DEFAULT_BASE_COLOR: [number, number, number, number] = [0.76, 0.79, 0.84, 1];
const DEFAULT_EMISSIVE: [number, number, number] = [0, 0, 0];

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if (b0 < 0xe0 && i < bytes.length) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++]! & 0x3f));
    } else if (b0 < 0xf0 && i + 1 < bytes.length) {
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f),
      );
    } else if (i + 2 < bytes.length) {
      const cp =
        (((b0 & 0x07) << 18) |
          ((bytes[i++]! & 0x3f) << 12) |
          ((bytes[i++]! & 0x3f) << 6) |
          (bytes[i++]! & 0x3f)) -
        0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

function normalizeVec3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len > 1e-12) return [x / len, y / len, z / len];
  return [0, 1, 0];
}

function computeTriangleNormals(
  positions: Float32Array,
  indices: Uint32Array | null,
  smooth: boolean,
): Float32Array {
  const normals = new Float32Array(positions.length);
  const count = indices ? indices.length : positions.length / 3;
  for (let i = 0; i + 2 < count; i += 3) {
    const ia = (indices ? indices[i]! : i) * 3;
    const ib = (indices ? indices[i + 1]! : i + 1) * 3;
    const ic = (indices ? indices[i + 2]! : i + 2) * 3;
    if (ia + 2 >= positions.length || ib + 2 >= positions.length || ic + 2 >= positions.length) {
      continue;
    }
    const ax = positions[ia]!,
      ay = positions[ia + 1]!,
      az = positions[ia + 2]!;
    const ux = positions[ib]! - ax,
      uy = positions[ib + 1]! - ay,
      uz = positions[ib + 2]! - az;
    const vx = positions[ic]! - ax,
      vy = positions[ic + 1]! - ay,
      vz = positions[ic + 2]! - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    if (smooth) {
      normals[ia] = normals[ia]! + nx;
      normals[ia + 1] = normals[ia + 1]! + ny;
      normals[ia + 2] = normals[ia + 2]! + nz;
      normals[ib] = normals[ib]! + nx;
      normals[ib + 1] = normals[ib + 1]! + ny;
      normals[ib + 2] = normals[ib + 2]! + nz;
      normals[ic] = normals[ic]! + nx;
      normals[ic + 1] = normals[ic + 1]! + ny;
      normals[ic + 2] = normals[ic + 2]! + nz;
    } else {
      const [fx, fy, fz] = normalizeVec3(nx, ny, nz);
      normals[ia] = fx;
      normals[ia + 1] = fy;
      normals[ia + 2] = fz;
      normals[ib] = fx;
      normals[ib + 1] = fy;
      normals[ib + 2] = fz;
      normals[ic] = fx;
      normals[ic + 1] = fy;
      normals[ic + 2] = fz;
    }
  }
  if (smooth) {
    for (let i = 0; i + 2 < normals.length; i += 3) {
      const [nx, ny, nz] = normalizeVec3(normals[i]!, normals[i + 1]!, normals[i + 2]!);
      normals[i] = nx;
      normals[i + 1] = ny;
      normals[i + 2] = nz;
    }
  }
  return normals;
}

function finalizeScene(
  format: ModelFormat,
  meshes: ModelMesh[],
  textures: ModelTexture[],
  warnings: string[] = [],
): ModelScene {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let totalVertices = 0,
    totalTriangles = 0,
    totalPoints = 0,
    totalLines = 0;

  for (const mesh of meshes) {
    const vCount = Math.floor(mesh.positions.length / 3);
    totalVertices += vCount;
    if (totalVertices > MAX_VERTICES) {
      throw new ModelParseError('too-complex', 'Model exceeds vertex limit');
    }
    const drawCount = mesh.indices ? mesh.indices.length : vCount;
    if (mesh.mode === 'triangles') totalTriangles += Math.floor(drawCount / 3);
    else if (mesh.mode === 'lines') totalLines += Math.floor(drawCount / 2);
    else totalPoints += drawCount;

    for (let i = 0; i + 2 < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!,
        y = mesh.positions[i + 1]!,
        z = mesh.positions[i + 2]!;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
  }

  if (!meshes.length || !Number.isFinite(minX)) {
    throw new ModelParseError('empty', 'This 3D file contains no renderable geometry');
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let radiusSq = 0;
  for (const mesh of meshes) {
    for (let i = 0; i + 2 < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!,
        y = mesh.positions[i + 1]!,
        z = mesh.positions[i + 2]!;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      const dx = x - cx,
        dy = y - cy,
        dz = z - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > radiusSq) radiusSq = d2;
    }
  }
  const radius = Math.sqrt(radiusSq) || 1;
  return {
    format,
    meshes,
    textures,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      center: [cx, cy, cz],
      radius,
    },
    stats: {
      meshes: meshes.length,
      vertices: totalVertices,
      triangles: totalTriangles,
      points: totalPoints,
      lines: totalLines,
    },
    warnings,
  };
}

function defaultMesh(
  partial: Pick<ModelMesh, 'mode' | 'positions' | 'normals'> & Partial<ModelMesh>,
): ModelMesh {
  return {
    uvs: null,
    colors: null,
    indices: null,
    baseColor: [...DEFAULT_BASE_COLOR],
    emissive: [...DEFAULT_EMISSIVE],
    metallic: 0.1,
    roughness: 0.55,
    doubleSided: true,
    alphaMode: 'OPAQUE',
    alphaCutoff: 0.5,
    textureIndex: null,
    ...partial,
  };
}

// ---------------------------------------------------------------------------
// STL (Binary & ASCII)
// ---------------------------------------------------------------------------
function parseStl(bytes: Uint8Array): ModelScene {
  if (bytes.byteLength >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = view.getUint32(80, true);
    if (triCount > 0 && 84 + triCount * 50 === bytes.byteLength) {
      if (triCount * 3 > MAX_VERTICES) {
        throw new ModelParseError('too-complex', 'STL triangle count exceeds limit');
      }
      const positions = new Float32Array(triCount * 9);
      const normals = new Float32Array(triCount * 9);
      let offset = 84;
      for (let i = 0; i < triCount; i++) {
        let nx = view.getFloat32(offset, true);
        let ny = view.getFloat32(offset + 4, true);
        let nz = view.getFloat32(offset + 8, true);
        const ax = view.getFloat32(offset + 12, true);
        const ay = view.getFloat32(offset + 16, true);
        const az = view.getFloat32(offset + 20, true);
        const bx = view.getFloat32(offset + 24, true);
        const by = view.getFloat32(offset + 28, true);
        const bz = view.getFloat32(offset + 32, true);
        const cx = view.getFloat32(offset + 36, true);
        const cy = view.getFloat32(offset + 40, true);
        const cz = view.getFloat32(offset + 44, true);
        offset += 50;

        const base = i * 9;
        positions[base] = ax;
        positions[base + 1] = ay;
        positions[base + 2] = az;
        positions[base + 3] = bx;
        positions[base + 4] = by;
        positions[base + 5] = bz;
        positions[base + 6] = cx;
        positions[base + 7] = cy;
        positions[base + 8] = cz;

        if (
          !Number.isFinite(nx) ||
          !Number.isFinite(ny) ||
          !Number.isFinite(nz) ||
          Math.hypot(nx, ny, nz) < 1e-6
        ) {
          const ux = bx - ax,
            uy = by - ay,
            uz = bz - az;
          const vx = cx - ax,
            vy = cy - ay,
            vz = cz - az;
          [nx, ny, nz] = normalizeVec3(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
        } else {
          [nx, ny, nz] = normalizeVec3(nx, ny, nz);
        }
        normals[base] = nx;
        normals[base + 1] = ny;
        normals[base + 2] = nz;
        normals[base + 3] = nx;
        normals[base + 4] = ny;
        normals[base + 5] = nz;
        normals[base + 6] = nx;
        normals[base + 7] = ny;
        normals[base + 8] = nz;
      }
      return finalizeScene('stl', [defaultMesh({ mode: 'triangles', positions, normals })], []);
    }
  }

  // ASCII STL
  const text = decodeUtf8(bytes);
  const posList: number[] = [];
  const normList: number[] = [];
  let fn: [number, number, number] | null = null;
  let faceVerts: number[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('facet normal')) {
      const parts = line.split(/\s+/);
      const nx = Number(parts[2]),
        ny = Number(parts[3]),
        nz = Number(parts[4]);
      fn =
        Number.isFinite(nx) &&
        Number.isFinite(ny) &&
        Number.isFinite(nz) &&
        Math.hypot(nx, ny, nz) > 1e-6
          ? normalizeVec3(nx, ny, nz)
          : null;
      faceVerts = [];
    } else if (line.startsWith('vertex')) {
      const parts = line.split(/\s+/);
      const x = Number(parts[1]),
        y = Number(parts[2]),
        z = Number(parts[3]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        faceVerts.push(x, y, z);
      }
    } else if (line.startsWith('endfacet')) {
      if (faceVerts.length >= 9) {
        const ax = faceVerts[0]!,
          ay = faceVerts[1]!,
          az = faceVerts[2]!;
        for (let k = 3; k + 5 < faceVerts.length; k += 3) {
          const bx = faceVerts[k]!,
            by = faceVerts[k + 1]!,
            bz = faceVerts[k + 2]!;
          const cx = faceVerts[k + 3]!,
            cy = faceVerts[k + 4]!,
            cz = faceVerts[k + 5]!;
          posList.push(ax, ay, az, bx, by, bz, cx, cy, cz);
          const n =
            fn ??
            normalizeVec3(
              (by - ay) * (cz - az) - (bz - az) * (cy - ay),
              (bz - az) * (cx - ax) - (bx - ax) * (cz - az),
              (bx - ax) * (cy - ay) - (by - ay) * (cx - ax),
            );
          normList.push(n[0], n[1], n[2], n[0], n[1], n[2], n[0], n[1], n[2]);
        }
      }
      faceVerts = [];
      fn = null;
    }
  }

  if (!posList.length) {
    throw new ModelParseError('invalid', 'Could not parse STL geometry');
  }
  return finalizeScene(
    'stl',
    [
      defaultMesh({
        mode: 'triangles',
        positions: new Float32Array(posList),
        normals: new Float32Array(normList),
      }),
    ],
    [],
  );
}

// ---------------------------------------------------------------------------
// Wavefront OBJ
// ---------------------------------------------------------------------------
function resolveObjIndex(raw: string | undefined, length: number): number {
  if (!raw) return -1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed === 0) return -1;
  return parsed > 0 ? parsed - 1 : length + parsed;
}

function parseObj(bytes: Uint8Array): ModelScene {
  const text = decodeUtf8(bytes);
  const srcPos: number[] = [];
  const srcCol: number[] = [];
  let hasVertexColor = false;
  const srcUv: number[] = [];
  const srcNorm: number[] = [];

  const triPos: number[] = [];
  const triNorm: number[] = [];
  const triUv: number[] = [];
  const triCol: number[] = [];
  let triHasNorm = false;
  let triHasUv = false;
  const linePos: number[] = [];
  const pointPos: number[] = [];

  const lines = text.split(/\r?\n/);
  let continued = '';
  for (let i = 0; i < lines.length; i++) {
    let line = continued + lines[i]!;
    if (line.endsWith('\\')) {
      continued = line.slice(0, -1) + ' ';
      continue;
    }
    continued = '';
    const comment = line.indexOf('#');
    if (comment >= 0) line = line.slice(0, comment);
    line = line.trim();
    if (!line) continue;

    const parts = line.split(/\s+/);
    const tag = parts[0];
    if (tag === 'v' && parts.length >= 4) {
      const x = Number(parts[1]),
        y = Number(parts[2]),
        z = Number(parts[3]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      srcPos.push(x, y, z);
      if (parts.length >= 7) {
        let r = Number(parts[4]),
          g = Number(parts[5]),
          b = Number(parts[6]);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          if (r > 1 || g > 1 || b > 1) {
            r /= 255;
            g /= 255;
            b /= 255;
          }
          srcCol.push(r, g, b, 1);
          hasVertexColor = true;
        } else {
          srcCol.push(DEFAULT_BASE_COLOR[0], DEFAULT_BASE_COLOR[1], DEFAULT_BASE_COLOR[2], 1);
        }
      } else {
        srcCol.push(DEFAULT_BASE_COLOR[0], DEFAULT_BASE_COLOR[1], DEFAULT_BASE_COLOR[2], 1);
      }
    } else if (tag === 'vt' && parts.length >= 3) {
      const u = Number(parts[1]),
        v = Number(parts[2]);
      srcUv.push(Number.isFinite(u) ? u : 0, Number.isFinite(v) ? 1 - v : 0);
    } else if (tag === 'vn' && parts.length >= 4) {
      const nx = Number(parts[1]),
        ny = Number(parts[2]),
        nz = Number(parts[3]);
      const [x, y, z] = normalizeVec3(
        Number.isFinite(nx) ? nx : 0,
        Number.isFinite(ny) ? ny : 1,
        Number.isFinite(nz) ? nz : 0,
      );
      srcNorm.push(x, y, z);
    } else if (tag === 'f' && parts.length >= 4) {
      const vCount = srcPos.length / 3;
      const vtCount = srcUv.length / 2;
      const vnCount = srcNorm.length / 3;
      const corners: [number, number, number][] = [];
      for (let k = 1; k < parts.length; k++) {
        const seg = parts[k]!.split('/');
        const vi = resolveObjIndex(seg[0], vCount);
        if (vi < 0 || vi >= vCount) continue;
        const ti = resolveObjIndex(seg[1], vtCount);
        const ni = resolveObjIndex(seg[2], vnCount);
        corners.push([vi, ti, ni]);
      }
      if (corners.length < 3) continue;
      const emitCorner = (
        c: [number, number, number],
        fallbackNormal: [number, number, number],
      ) => {
        const [vi, ti, ni] = c;
        triPos.push(srcPos[vi * 3]!, srcPos[vi * 3 + 1]!, srcPos[vi * 3 + 2]!);
        if (ni >= 0 && ni < vnCount) {
          triHasNorm = true;
          triNorm.push(srcNorm[ni * 3]!, srcNorm[ni * 3 + 1]!, srcNorm[ni * 3 + 2]!);
        } else {
          triNorm.push(fallbackNormal[0], fallbackNormal[1], fallbackNormal[2]);
        }
        if (ti >= 0 && ti < vtCount) {
          triHasUv = true;
          triUv.push(srcUv[ti * 2]!, srcUv[ti * 2 + 1]!);
        } else {
          triUv.push(0, 0);
        }
        if (hasVertexColor) {
          triCol.push(
            srcCol[vi * 4]!,
            srcCol[vi * 4 + 1]!,
            srcCol[vi * 4 + 2]!,
            srcCol[vi * 4 + 3]!,
          );
        }
      };
      const c0 = corners[0]!;
      const ax = srcPos[c0[0] * 3]!,
        ay = srcPos[c0[0] * 3 + 1]!,
        az = srcPos[c0[0] * 3 + 2]!;
      for (let k = 1; k + 1 < corners.length; k++) {
        const c1 = corners[k]!,
          c2 = corners[k + 1]!;
        const bx = srcPos[c1[0] * 3]!,
          by = srcPos[c1[0] * 3 + 1]!,
          bz = srcPos[c1[0] * 3 + 2]!;
        const cx = srcPos[c2[0] * 3]!,
          cy = srcPos[c2[0] * 3 + 1]!,
          cz = srcPos[c2[0] * 3 + 2]!;
        const fn = normalizeVec3(
          (by - ay) * (cz - az) - (bz - az) * (cy - ay),
          (bz - az) * (cx - ax) - (bx - ax) * (cz - az),
          (bx - ax) * (cy - ay) - (by - ay) * (cx - ax),
        );
        emitCorner(c0, fn);
        emitCorner(c1, fn);
        emitCorner(c2, fn);
        if (triPos.length / 3 > MAX_VERTICES) {
          throw new ModelParseError('too-complex', 'OBJ model exceeds vertex limit');
        }
      }
    } else if (tag === 'l' && parts.length >= 3) {
      const vCount = srcPos.length / 3;
      const idx: number[] = [];
      for (let k = 1; k < parts.length; k++) {
        const vi = resolveObjIndex(parts[k]!.split('/')[0], vCount);
        if (vi >= 0 && vi < vCount) idx.push(vi);
      }
      for (let k = 0; k + 1 < idx.length; k++) {
        const a = idx[k]!,
          b = idx[k + 1]!;
        linePos.push(
          srcPos[a * 3]!,
          srcPos[a * 3 + 1]!,
          srcPos[a * 3 + 2]!,
          srcPos[b * 3]!,
          srcPos[b * 3 + 1]!,
          srcPos[b * 3 + 2]!,
        );
      }
    } else if (tag === 'p' && parts.length >= 2) {
      const vCount = srcPos.length / 3;
      for (let k = 1; k < parts.length; k++) {
        const vi = resolveObjIndex(parts[k]!.split('/')[0], vCount);
        if (vi >= 0 && vi < vCount) {
          pointPos.push(srcPos[vi * 3]!, srcPos[vi * 3 + 1]!, srcPos[vi * 3 + 2]!);
        }
      }
    }
  }

  const meshes: ModelMesh[] = [];
  if (triPos.length) {
    meshes.push(
      defaultMesh({
        mode: 'triangles',
        positions: new Float32Array(triPos),
        normals: triHasNorm ? new Float32Array(triNorm) : new Float32Array(triNorm),
        uvs: triHasUv ? new Float32Array(triUv) : null,
        colors: hasVertexColor ? new Float32Array(triCol) : null,
        baseColor: hasVertexColor ? [1, 1, 1, 1] : [...DEFAULT_BASE_COLOR],
      }),
    );
  }
  if (linePos.length) {
    meshes.push(
      defaultMesh({ mode: 'lines', positions: new Float32Array(linePos), normals: null }),
    );
  }
  if (pointPos.length) {
    meshes.push(
      defaultMesh({ mode: 'points', positions: new Float32Array(pointPos), normals: null }),
    );
  }
  if (!meshes.length && srcPos.length) {
    meshes.push(
      defaultMesh({
        mode: 'points',
        positions: new Float32Array(srcPos),
        normals: null,
        colors: hasVertexColor ? new Float32Array(srcCol) : null,
        baseColor: hasVertexColor ? [1, 1, 1, 1] : [...DEFAULT_BASE_COLOR],
      }),
    );
  }
  return finalizeScene('obj', meshes, []);
}

// ---------------------------------------------------------------------------
// Stanford PLY (ASCII, binary_little_endian, binary_big_endian)
// ---------------------------------------------------------------------------
interface PlyProperty {
  name: string;
  isList: boolean;
  countType?: string;
  type: string;
}

interface PlyElement {
  name: string;
  count: number;
  properties: PlyProperty[];
}

function plyTypeSize(type: string): number {
  switch (type) {
    case 'char':
    case 'int8':
    case 'uchar':
    case 'uint8':
      return 1;
    case 'short':
    case 'int16':
    case 'ushort':
    case 'uint16':
      return 2;
    case 'int':
    case 'int32':
    case 'uint':
    case 'uint32':
    case 'float':
    case 'float32':
      return 4;
    case 'double':
    case 'float64':
      return 8;
    default:
      throw new ModelParseError('invalid', `Unsupported PLY property type: ${type}`);
  }
}

function readPlyScalar(
  view: DataView,
  offset: number,
  type: string,
  littleEndian: boolean,
): [number, number] {
  const size = plyTypeSize(type);
  if (offset + size > view.byteLength) {
    throw new ModelParseError('invalid', 'Unexpected end of PLY binary data');
  }
  switch (type) {
    case 'char':
    case 'int8':
      return [view.getInt8(offset), 1];
    case 'uchar':
    case 'uint8':
      return [view.getUint8(offset), 1];
    case 'short':
    case 'int16':
      return [view.getInt16(offset, littleEndian), 2];
    case 'ushort':
    case 'uint16':
      return [view.getUint16(offset, littleEndian), 2];
    case 'int':
    case 'int32':
      return [view.getInt32(offset, littleEndian), 4];
    case 'uint':
    case 'uint32':
      return [view.getUint32(offset, littleEndian), 4];
    case 'float':
    case 'float32':
      return [view.getFloat32(offset, littleEndian), 4];
    case 'double':
    case 'float64':
      return [view.getFloat64(offset, littleEndian), 8];
    default:
      throw new ModelParseError('invalid', `Unsupported PLY property type: ${type}`);
  }
}

function isPlyIntegerColor(type: string): boolean {
  return type === 'uchar' || type === 'uint8' || type === 'ushort' || type === 'uint16';
}

function parsePly(bytes: Uint8Array): ModelScene {
  // Find end_header in raw bytes to preserve exact binary offset.
  const marker = 'end_header';
  let headerEnd = -1;
  const searchLimit = Math.min(bytes.length, 65536);
  for (let i = 0; i < searchLimit - marker.length; i++) {
    let matched = true;
    for (let j = 0; j < marker.length; j++) {
      if (bytes[i + j] !== marker.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      let next = i + marker.length;
      if (bytes[next] === 13) next++;
      if (bytes[next] === 10) next++;
      headerEnd = next;
      break;
    }
  }
  if (headerEnd < 0) throw new ModelParseError('invalid', 'Missing PLY end_header');

  const headerLines = decodeUtf8(bytes.subarray(0, headerEnd)).split(/\r?\n/);
  if (headerLines[0]?.trim() !== 'ply') {
    throw new ModelParseError('invalid', 'Invalid PLY header');
  }
  let format: 'ascii' | 'binary_little_endian' | 'binary_big_endian' | null = null;
  const elements: PlyElement[] = [];
  for (let i = 1; i < headerLines.length; i++) {
    const line = headerLines[i]!.trim();
    if (!line || line.startsWith('comment') || line.startsWith('obj_info')) continue;
    if (line === 'end_header') break;
    const parts = line.split(/\s+/);
    if (parts[0] === 'format') {
      if (
        parts[1] === 'ascii' ||
        parts[1] === 'binary_little_endian' ||
        parts[1] === 'binary_big_endian'
      ) {
        format = parts[1];
      } else {
        throw new ModelParseError('invalid', `Unsupported PLY format: ${parts[1] ?? ''}`);
      }
    } else if (parts[0] === 'element' && parts.length >= 3) {
      const count = Number.parseInt(parts[2]!, 10);
      if (!Number.isFinite(count) || count < 0 || count > MAX_VERTICES) {
        throw new ModelParseError('too-complex', 'PLY element count exceeds limit');
      }
      elements.push({ name: parts[1]!, count, properties: [] });
    } else if (parts[0] === 'property' && elements.length > 0) {
      const current = elements[elements.length - 1]!;
      if (parts[1] === 'list' && parts.length >= 5) {
        current.properties.push({
          name: parts[4]!,
          isList: true,
          countType: parts[2]!,
          type: parts[3]!,
        });
      } else if (parts.length >= 3) {
        current.properties.push({ name: parts[2]!, isList: false, type: parts[1]! });
      }
    }
  }
  if (!format) throw new ModelParseError('invalid', 'Missing PLY format declaration');

  const vertexEl = elements.find((e) => e.name === 'vertex');
  if (!vertexEl || vertexEl.count === 0) {
    throw new ModelParseError('empty', 'PLY file has no vertices');
  }
  const hasNormals =
    vertexEl.properties.some((p) => p.name === 'nx') &&
    vertexEl.properties.some((p) => p.name === 'ny') &&
    vertexEl.properties.some((p) => p.name === 'nz');
  const rProp = vertexEl.properties.find((p) => p.name === 'red' || p.name === 'r');
  const gProp = vertexEl.properties.find((p) => p.name === 'green' || p.name === 'g');
  const bProp = vertexEl.properties.find((p) => p.name === 'blue' || p.name === 'b');
  const aProp = vertexEl.properties.find((p) => p.name === 'alpha' || p.name === 'a');
  const hasColors = Boolean(rProp && gProp && bProp);

  const positions = new Float32Array(vertexEl.count * 3);
  const normals = hasNormals ? new Float32Array(vertexEl.count * 3) : null;
  const colors = hasColors ? new Float32Array(vertexEl.count * 4) : null;
  const indicesList: number[] = [];

  if (format === 'ascii') {
    const bodyLines = decodeUtf8(bytes.subarray(headerEnd))
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    let cursor = 0;
    for (const el of elements) {
      if (el.name === 'vertex') {
        for (let i = 0; i < el.count; i++) {
          const line = bodyLines[cursor++];
          if (!line) throw new ModelParseError('invalid', 'Truncated PLY vertex section');
          const tokens = line.split(/\s+/);
          let ti = 0;
          let vx = 0,
            vy = 0,
            vz = 0,
            nx = 0,
            ny = 1,
            nz = 0,
            r = 1,
            g = 1,
            b = 1,
            a = 1;
          for (const prop of el.properties) {
            if (prop.isList) {
              const n = Number.parseInt(tokens[ti++] ?? '0', 10);
              ti += Math.max(0, n);
              continue;
            }
            const val = Number(tokens[ti++] ?? '0');
            if (prop.name === 'x') vx = val;
            else if (prop.name === 'y') vy = val;
            else if (prop.name === 'z') vz = val;
            else if (prop.name === 'nx') nx = val;
            else if (prop.name === 'ny') ny = val;
            else if (prop.name === 'nz') nz = val;
            else if (prop === rProp) r = isPlyIntegerColor(prop.type) ? val / 255 : val;
            else if (prop === gProp) g = isPlyIntegerColor(prop.type) ? val / 255 : val;
            else if (prop === bProp) b = isPlyIntegerColor(prop.type) ? val / 255 : val;
            else if (prop === aProp) a = isPlyIntegerColor(prop.type) ? val / 255 : val;
          }
          positions[i * 3] = vx;
          positions[i * 3 + 1] = vy;
          positions[i * 3 + 2] = vz;
          if (normals) {
            const [nnx, nny, nnz] = normalizeVec3(nx, ny, nz);
            normals[i * 3] = nnx;
            normals[i * 3 + 1] = nny;
            normals[i * 3 + 2] = nnz;
          }
          if (colors) {
            colors[i * 4] = r;
            colors[i * 4 + 1] = g;
            colors[i * 4 + 2] = b;
            colors[i * 4 + 3] = a;
          }
        }
      } else if (el.name === 'face') {
        for (let i = 0; i < el.count; i++) {
          const line = bodyLines[cursor++];
          if (!line) break;
          const tokens = line.split(/\s+/);
          let ti = 0;
          for (const prop of el.properties) {
            if (prop.isList) {
              const n = Number.parseInt(tokens[ti++] ?? '0', 10);
              if ((prop.name === 'vertex_indices' || prop.name === 'vertex_index') && n >= 3) {
                const v0 = Number.parseInt(tokens[ti]!, 10);
                for (let k = 1; k + 1 < n; k++) {
                  const v1 = Number.parseInt(tokens[ti + k]!, 10);
                  const v2 = Number.parseInt(tokens[ti + k + 1]!, 10);
                  if (
                    v0 >= 0 &&
                    v1 >= 0 &&
                    v2 >= 0 &&
                    v0 < vertexEl.count &&
                    v1 < vertexEl.count &&
                    v2 < vertexEl.count
                  ) {
                    indicesList.push(v0, v1, v2);
                    if (indicesList.length > MAX_INDICES) {
                      throw new ModelParseError('too-complex', 'PLY face count exceeds limit');
                    }
                  }
                }
              }
              ti += Math.max(0, n);
            } else {
              ti++;
            }
          }
        }
      } else {
        cursor += el.count;
      }
    }
  } else {
    const littleEndian = format === 'binary_little_endian';
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = headerEnd;
    for (const el of elements) {
      if (el.name === 'vertex') {
        for (let i = 0; i < el.count; i++) {
          let vx = 0,
            vy = 0,
            vz = 0,
            nx = 0,
            ny = 1,
            nz = 0,
            r = 1,
            g = 1,
            b = 1,
            a = 1;
          for (const prop of el.properties) {
            if (prop.isList) {
              const [count, step] = readPlyScalar(view, offset, prop.countType!, littleEndian);
              offset += step + Math.max(0, count) * plyTypeSize(prop.type);
              continue;
            }
            const [val, step] = readPlyScalar(view, offset, prop.type, littleEndian);
            offset += step;
            if (prop.name === 'x') vx = val;
            else if (prop.name === 'y') vy = val;
            else if (prop.name === 'z') vz = val;
            else if (prop.name === 'nx') nx = val;
            else if (prop.name === 'ny') ny = val;
            else if (prop.name === 'nz') nz = val;
            else if (prop === rProp) r = isPlyIntegerColor(prop.type) ? val / 255 : val;
            else if (prop === gProp) g = isPlyIntegerColor(prop.type) ? val / 255 : val;
            else if (prop === bProp) b = isPlyIntegerColor(prop.type) ? val / 255 : val;
            else if (prop === aProp) a = isPlyIntegerColor(prop.type) ? val / 255 : val;
          }
          positions[i * 3] = vx;
          positions[i * 3 + 1] = vy;
          positions[i * 3 + 2] = vz;
          if (normals) {
            const [nnx, nny, nnz] = normalizeVec3(nx, ny, nz);
            normals[i * 3] = nnx;
            normals[i * 3 + 1] = nny;
            normals[i * 3 + 2] = nnz;
          }
          if (colors) {
            colors[i * 4] = r;
            colors[i * 4 + 1] = g;
            colors[i * 4 + 2] = b;
            colors[i * 4 + 3] = a;
          }
        }
      } else if (el.name === 'face') {
        for (let i = 0; i < el.count; i++) {
          for (const prop of el.properties) {
            if (prop.isList) {
              const [count, step] = readPlyScalar(view, offset, prop.countType!, littleEndian);
              offset += step;
              if (count < 0 || count > 1024) {
                throw new ModelParseError('invalid', 'Invalid PLY face vertex list');
              }
              const poly: number[] = [];
              for (let k = 0; k < count; k++) {
                const [idx, idxStep] = readPlyScalar(view, offset, prop.type, littleEndian);
                offset += idxStep;
                poly.push(idx);
              }
              if (
                (prop.name === 'vertex_indices' || prop.name === 'vertex_index') &&
                poly.length >= 3
              ) {
                const v0 = poly[0]!;
                for (let k = 1; k + 1 < poly.length; k++) {
                  const v1 = poly[k]!,
                    v2 = poly[k + 1]!;
                  if (
                    v0 >= 0 &&
                    v1 >= 0 &&
                    v2 >= 0 &&
                    v0 < vertexEl.count &&
                    v1 < vertexEl.count &&
                    v2 < vertexEl.count
                  ) {
                    indicesList.push(v0, v1, v2);
                    if (indicesList.length > MAX_INDICES) {
                      throw new ModelParseError('too-complex', 'PLY face count exceeds limit');
                    }
                  }
                }
              }
            } else {
              offset += plyTypeSize(prop.type);
            }
          }
        }
      } else {
        for (let i = 0; i < el.count; i++) {
          for (const prop of el.properties) {
            if (prop.isList) {
              const [count, step] = readPlyScalar(view, offset, prop.countType!, littleEndian);
              offset += step + Math.max(0, count) * plyTypeSize(prop.type);
            } else {
              offset += plyTypeSize(prop.type);
            }
          }
        }
      }
    }
  }

  if (indicesList.length >= 3) {
    const indices = new Uint32Array(indicesList);
    const finalNormals = normals ?? computeTriangleNormals(positions, indices, true);
    return finalizeScene(
      'ply',
      [
        defaultMesh({
          mode: 'triangles',
          positions,
          normals: finalNormals,
          colors,
          indices,
          baseColor: colors ? [1, 1, 1, 1] : [...DEFAULT_BASE_COLOR],
        }),
      ],
      [],
    );
  }
  return finalizeScene(
    'ply',
    [
      defaultMesh({
        mode: 'points',
        positions,
        normals,
        colors,
        baseColor: colors ? [1, 1, 1, 1] : [...DEFAULT_BASE_COLOR],
      }),
    ],
    [],
  );
}

// ---------------------------------------------------------------------------
// glTF 2.0 / GLB
// ---------------------------------------------------------------------------
type Mat4 = Float64Array;

function mat4Identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!,
      b1 = b[col * 4 + 1]!,
      b2 = b[col * 4 + 2]!,
      b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

function mat4FromTrs(
  t: readonly number[] | undefined,
  q: readonly number[] | undefined,
  s: readonly number[] | undefined,
): Mat4 {
  const tx = t?.[0] ?? 0,
    ty = t?.[1] ?? 0,
    tz = t?.[2] ?? 0;
  const qx = q?.[0] ?? 0,
    qy = q?.[1] ?? 0,
    qz = q?.[2] ?? 0,
    qw = q?.[3] ?? 1;
  const sx = s?.[0] ?? 1,
    sy = s?.[1] ?? 1,
    sz = s?.[2] ?? 1;

  const x2 = qx + qx,
    y2 = qy + qy,
    z2 = qz + qz;
  const xx = qx * x2,
    xy = qx * y2,
    xz = qx * z2;
  const yy = qy * y2,
    yz = qy * z2,
    zz = qz * z2;
  const wx = qw * x2,
    wy = qw * y2,
    wz = qw * z2;

  const m = new Float64Array(16);
  m[0] = (1 - (yy + zz)) * sx;
  m[1] = (xy + wz) * sx;
  m[2] = (xz - wy) * sx;
  m[3] = 0;
  m[4] = (xy - wz) * sy;
  m[5] = (1 - (xx + zz)) * sy;
  m[6] = (yz + wx) * sy;
  m[7] = 0;
  m[8] = (xz + wy) * sz;
  m[9] = (yz - wx) * sz;
  m[10] = (1 - (xx + yy)) * sz;
  m[11] = 0;
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  m[15] = 1;
  return m;
}

function mat3NormalFromMat4(m: Mat4): { mat: Float64Array; det: number } {
  const a00 = m[0]!,
    a01 = m[1]!,
    a02 = m[2]!;
  const a10 = m[4]!,
    a11 = m[5]!,
    a12 = m[6]!;
  const a20 = m[8]!,
    a21 = m[9]!,
    a22 = m[10]!;

  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;
  const det = a00 * b01 + a01 * b11 + a02 * b21;
  const out = new Float64Array(9);
  if (Math.abs(det) < 1e-12) {
    out[0] = 1;
    out[4] = 1;
    out[8] = 1;
    return { mat: out, det: 1 };
  }
  const inv = 1 / det;
  // Inverse transpose (column-major)
  out[0] = b01 * inv;
  out[3] = (-a22 * a01 + a02 * a21) * inv;
  out[6] = (a12 * a01 - a02 * a11) * inv;
  out[1] = b11 * inv;
  out[4] = (a22 * a00 - a02 * a20) * inv;
  out[7] = (-a12 * a00 + a02 * a10) * inv;
  out[2] = b21 * inv;
  out[5] = (-a21 * a00 + a01 * a20) * inv;
  out[8] = (a11 * a00 - a01 * a10) * inv;
  return { mat: out, det };
}

interface GltfDocument {
  extensionsRequired?: string[];
  extensionsUsed?: string[];
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: {
    mesh?: number;
    children?: number[];
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
  }[];
  meshes?: {
    primitives?: {
      attributes?: Record<string, number>;
      indices?: number;
      material?: number;
      mode?: number;
      extensions?: Record<string, unknown>;
    }[];
  }[];
  accessors?: {
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    normalized?: boolean;
    count: number;
    type: string;
    sparse?: {
      count: number;
      indices: { bufferView: number; byteOffset?: number; componentType: number };
      values: { bufferView: number; byteOffset?: number };
    };
  }[];
  bufferViews?: {
    buffer: number;
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
  }[];
  buffers?: { uri?: string; byteLength: number }[];
  materials?: {
    pbrMetallicRoughness?: {
      baseColorFactor?: number[];
      metallicFactor?: number;
      roughnessFactor?: number;
      baseColorTexture?: { index: number };
    };
    emissiveFactor?: number[];
    doubleSided?: boolean;
    alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
    alphaCutoff?: number;
  }[];
  textures?: { source?: number }[];
  images?: { uri?: string; mimeType?: string; bufferView?: number }[];
}

const GLTF_TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

function gltfComponentSize(componentType: number): number {
  switch (componentType) {
    case 5120: // BYTE
    case 5121: // UNSIGNED_BYTE
      return 1;
    case 5122: // SHORT
    case 5123: // UNSIGNED_SHORT
      return 2;
    case 5125: // UNSIGNED_INT
    case 5126: // FLOAT
      return 4;
    default:
      throw new ModelParseError('invalid', `Unsupported glTF componentType: ${componentType}`);
  }
}

function readGltfComponent(
  view: DataView,
  offset: number,
  componentType: number,
  normalized: boolean,
): number {
  switch (componentType) {
    case 5120: {
      const v = view.getInt8(offset);
      return normalized ? Math.max(v / 127, -1) : v;
    }
    case 5121: {
      const v = view.getUint8(offset);
      return normalized ? v / 255 : v;
    }
    case 5122: {
      const v = view.getInt16(offset, true);
      return normalized ? Math.max(v / 32767, -1) : v;
    }
    case 5123: {
      const v = view.getUint16(offset, true);
      return normalized ? v / 65535 : v;
    }
    case 5125:
      return view.getUint32(offset, true);
    case 5126:
      return view.getFloat32(offset, true);
    default:
      throw new ModelParseError('invalid', `Unsupported glTF componentType: ${componentType}`);
  }
}

function decodeDataUri(uri: string): { mimeType: string; bytes: Uint8Array } | null {
  if (!uri.startsWith('data:')) return null;
  const comma = uri.indexOf(',');
  if (comma < 0) throw new ModelParseError('invalid', 'Malformed data URI in glTF');
  const meta = uri.slice(5, comma);
  const payload = uri.slice(comma + 1);
  const isBase64 = /;base64$/i.test(meta);
  const mimeType = meta.replace(/;base64$/i, '').split(';')[0] || 'application/octet-stream';
  if (isBase64) {
    return { mimeType, bytes: base64ToBytes(payload) };
  }
  const decoded = decodeURIComponent(payload);
  const out = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) out[i] = decoded.charCodeAt(i) & 255;
  return { mimeType, bytes: out };
}

function readGltfAccessorFloat(
  doc: GltfDocument,
  buffers: Uint8Array[],
  accessorIndex: number,
  forceNormalized = false,
): { data: Float32Array; components: number; count: number } {
  const accessor = doc.accessors?.[accessorIndex];
  if (!accessor) throw new ModelParseError('invalid', `Missing glTF accessor ${accessorIndex}`);
  const components = GLTF_TYPE_COMPONENTS[accessor.type];
  if (!components)
    throw new ModelParseError('invalid', `Unsupported glTF accessor type ${accessor.type}`);
  if (accessor.count < 0 || accessor.count > MAX_VERTICES) {
    throw new ModelParseError('too-complex', 'glTF accessor exceeds vertex limit');
  }
  const compSize = gltfComponentSize(accessor.componentType);
  const normalized = forceNormalized || Boolean(accessor.normalized);
  const out = new Float32Array(accessor.count * components);

  if (accessor.bufferView !== undefined) {
    const bv = doc.bufferViews?.[accessor.bufferView];
    if (!bv) throw new ModelParseError('invalid', `Missing glTF bufferView ${accessor.bufferView}`);
    const buf = buffers[bv.buffer];
    if (!buf) throw new ModelParseError('invalid', `Missing glTF buffer ${bv.buffer}`);
    const baseOffset = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const stride = bv.byteStride ?? compSize * components;
    if (
      accessor.count > 0 &&
      baseOffset + (accessor.count - 1) * stride + compSize * components > buf.byteLength
    ) {
      throw new ModelParseError('invalid', 'glTF accessor out of buffer bounds');
    }
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let i = 0; i < accessor.count; i++) {
      const elemOffset = baseOffset + i * stride;
      for (let c = 0; c < components; c++) {
        out[i * components + c] = readGltfComponent(
          view,
          elemOffset + c * compSize,
          accessor.componentType,
          normalized,
        );
      }
    }
  }

  if (accessor.sparse) {
    const sp = accessor.sparse;
    const idxBv = doc.bufferViews?.[sp.indices.bufferView];
    const valBv = doc.bufferViews?.[sp.values.bufferView];
    if (!idxBv || !valBv) throw new ModelParseError('invalid', 'Missing glTF sparse bufferView');
    const idxBuf = buffers[idxBv.buffer];
    const valBuf = buffers[valBv.buffer];
    if (!idxBuf || !valBuf) throw new ModelParseError('invalid', 'Missing glTF sparse buffer');
    const idxView = new DataView(idxBuf.buffer, idxBuf.byteOffset, idxBuf.byteLength);
    const valView = new DataView(valBuf.buffer, valBuf.byteOffset, valBuf.byteLength);
    const idxCompSize = gltfComponentSize(sp.indices.componentType);
    const idxBase = (idxBv.byteOffset ?? 0) + (sp.indices.byteOffset ?? 0);
    const valBase = (valBv.byteOffset ?? 0) + (sp.values.byteOffset ?? 0);
    for (let i = 0; i < sp.count; i++) {
      const targetIndex = readGltfComponent(
        idxView,
        idxBase + i * idxCompSize,
        sp.indices.componentType,
        false,
      );
      if (targetIndex < 0 || targetIndex >= accessor.count) continue;
      for (let c = 0; c < components; c++) {
        out[targetIndex * components + c] = readGltfComponent(
          valView,
          valBase + (i * components + c) * compSize,
          accessor.componentType,
          normalized,
        );
      }
    }
  }

  return { data: out, components, count: accessor.count };
}

function readGltfIndices(
  doc: GltfDocument,
  buffers: Uint8Array[],
  accessorIndex: number,
): Uint32Array {
  const accessor = doc.accessors?.[accessorIndex];
  if (!accessor)
    throw new ModelParseError('invalid', `Missing glTF index accessor ${accessorIndex}`);
  if (accessor.count < 0 || accessor.count > MAX_INDICES) {
    throw new ModelParseError('too-complex', 'glTF index count exceeds limit');
  }
  const bv = accessor.bufferView !== undefined ? doc.bufferViews?.[accessor.bufferView] : undefined;
  if (!bv) throw new ModelParseError('invalid', 'Missing glTF index bufferView');
  const buf = buffers[bv.buffer];
  if (!buf) throw new ModelParseError('invalid', 'Missing glTF index buffer');
  const compSize = gltfComponentSize(accessor.componentType);
  const stride = bv.byteStride ?? compSize;
  const baseOffset = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  if (
    accessor.count > 0 &&
    baseOffset + (accessor.count - 1) * stride + compSize > buf.byteLength
  ) {
    throw new ModelParseError('invalid', 'glTF index accessor out of bounds');
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Uint32Array(accessor.count);
  for (let i = 0; i < accessor.count; i++) {
    out[i] = readGltfComponent(view, baseOffset + i * stride, accessor.componentType, false);
  }
  return out;
}

function parseGltfDocument(
  doc: GltfDocument,
  binChunk: Uint8Array | null,
  format: 'glb' | 'gltf',
): ModelScene {
  const required = doc.extensionsRequired ?? [];
  if (
    required.includes('KHR_draco_mesh_compression') ||
    required.includes('EXT_meshopt_compression')
  ) {
    throw new ModelParseError(
      'unsupported-compression',
      'This glTF model requires Draco or Meshopt decompression, which is not supported in inline preview.',
    );
  }

  const buffers: Uint8Array[] = [];
  for (let i = 0; i < (doc.buffers?.length ?? 0); i++) {
    const b = doc.buffers![i]!;
    if (!b.uri) {
      if (i === 0 && binChunk) {
        buffers.push(binChunk);
      } else {
        throw new ModelParseError('invalid', `Missing binary buffer ${i}`);
      }
    } else {
      const decoded = decodeDataUri(b.uri);
      if (!decoded) {
        throw new ModelParseError(
          'external-resources',
          'External .bin buffers are not accessible in single-file preview. Export as a self-contained .glb or embedded .gltf.',
        );
      }
      buffers.push(decoded.bytes);
    }
  }

  const warnings: string[] = [];
  const textures: ModelTexture[] = [];
  const imageToTexture = new Map<number, number>();
  for (let i = 0; i < (doc.images?.length ?? 0); i++) {
    const img = doc.images![i]!;
    if (img.bufferView !== undefined) {
      const bv = doc.bufferViews?.[img.bufferView];
      const buf = bv ? buffers[bv.buffer] : undefined;
      if (bv && buf) {
        const start = bv.byteOffset ?? 0;
        const end = start + bv.byteLength;
        if (end <= buf.byteLength) {
          imageToTexture.set(i, textures.length);
          textures.push({
            mimeType: img.mimeType || 'image/png',
            bytes: buf.slice(start, end),
          });
        }
      }
    } else if (img.uri) {
      const decoded = decodeDataUri(img.uri);
      if (decoded) {
        imageToTexture.set(i, textures.length);
        textures.push(decoded);
      } else if (!warnings.includes('external-textures-skipped')) {
        warnings.push('external-textures-skipped');
      }
    }
  }

  const meshes: ModelMesh[] = [];
  const emitMesh = (meshIndex: number, worldMatrix: Mat4) => {
    const gltfMesh = doc.meshes?.[meshIndex];
    if (!gltfMesh?.primitives?.length) return;
    const { mat: normalMat, det } = mat3NormalFromMat4(worldMatrix);
    const flipped = det < 0;

    for (const prim of gltfMesh.primitives) {
      if (
        prim.extensions &&
        ('KHR_draco_mesh_compression' in prim.extensions ||
          'EXT_meshopt_compression' in prim.extensions)
      ) {
        throw new ModelParseError(
          'unsupported-compression',
          'This glTF primitive uses Draco or Meshopt compression, which is not supported in inline preview.',
        );
      }
      const posAccessor = prim.attributes?.POSITION;
      if (posAccessor === undefined) continue;
      const posSrc = readGltfAccessorFloat(doc, buffers, posAccessor);
      const count = posSrc.count;
      if (count === 0) continue;

      const positions = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        const x = posSrc.data[i * 3]!,
          y = posSrc.data[i * 3 + 1]!,
          z = posSrc.data[i * 3 + 2]!;
        positions[i * 3] =
          worldMatrix[0]! * x + worldMatrix[4]! * y + worldMatrix[8]! * z + worldMatrix[12]!;
        positions[i * 3 + 1] =
          worldMatrix[1]! * x + worldMatrix[5]! * y + worldMatrix[9]! * z + worldMatrix[13]!;
        positions[i * 3 + 2] =
          worldMatrix[2]! * x + worldMatrix[6]! * y + worldMatrix[10]! * z + worldMatrix[14]!;
      }

      let normals: Float32Array | null = null;
      if (prim.attributes?.NORMAL !== undefined) {
        const normSrc = readGltfAccessorFloat(doc, buffers, prim.attributes.NORMAL);
        if (normSrc.count === count) {
          normals = new Float32Array(count * 3);
          for (let i = 0; i < count; i++) {
            const nx = normSrc.data[i * 3]!,
              ny = normSrc.data[i * 3 + 1]!,
              nz = normSrc.data[i * 3 + 2]!;
            const tx = normalMat[0]! * nx + normalMat[3]! * ny + normalMat[6]! * nz;
            const ty = normalMat[1]! * nx + normalMat[4]! * ny + normalMat[7]! * nz;
            const tz = normalMat[2]! * nx + normalMat[5]! * ny + normalMat[8]! * nz;
            const [rx, ry, rz] = normalizeVec3(tx, ty, tz);
            normals[i * 3] = rx;
            normals[i * 3 + 1] = ry;
            normals[i * 3 + 2] = rz;
          }
        }
      }

      let uvs: Float32Array | null = null;
      if (prim.attributes?.TEXCOORD_0 !== undefined) {
        const uvSrc = readGltfAccessorFloat(doc, buffers, prim.attributes.TEXCOORD_0);
        if (uvSrc.count === count && uvSrc.components === 2) {
          uvs = uvSrc.data;
        }
      }

      let colors: Float32Array | null = null;
      if (prim.attributes?.COLOR_0 !== undefined) {
        const colAccessor = doc.accessors?.[prim.attributes.COLOR_0];
        const forceNorm =
          colAccessor?.componentType === 5121 || colAccessor?.componentType === 5123;
        const colSrc = readGltfAccessorFloat(doc, buffers, prim.attributes.COLOR_0, forceNorm);
        if (colSrc.count === count && (colSrc.components === 3 || colSrc.components === 4)) {
          colors = new Float32Array(count * 4);
          for (let i = 0; i < count; i++) {
            colors[i * 4] = colSrc.data[i * colSrc.components]!;
            colors[i * 4 + 1] = colSrc.data[i * colSrc.components + 1]!;
            colors[i * 4 + 2] = colSrc.data[i * colSrc.components + 2]!;
            colors[i * 4 + 3] = colSrc.components === 4 ? colSrc.data[i * 4 + 3]! : 1;
          }
        }
      }

      const rawMode = prim.mode ?? 4;
      const rawIndices =
        prim.indices !== undefined ? readGltfIndices(doc, buffers, prim.indices) : null;
      let mode: ModelPrimitiveMode = 'triangles';
      let indices: Uint32Array | null = rawIndices;

      if (rawMode === 4) {
        mode = 'triangles';
        if (flipped) {
          if (indices) {
            const copy = new Uint32Array(indices.length);
            for (let i = 0; i + 2 < indices.length; i += 3) {
              copy[i] = indices[i]!;
              copy[i + 1] = indices[i + 2]!;
              copy[i + 2] = indices[i + 1]!;
            }
            indices = copy;
          } else {
            const copy = new Uint32Array(count);
            for (let i = 0; i + 2 < count; i += 3) {
              copy[i] = i;
              copy[i + 1] = i + 2;
              copy[i + 2] = i + 1;
            }
            indices = copy;
          }
        }
      } else if (rawMode === 5) {
        // TRIANGLE_STRIP
        mode = 'triangles';
        const n = rawIndices ? rawIndices.length : count;
        if (n < 3) continue;
        const expanded = new Uint32Array((n - 2) * 3);
        for (let i = 0; i < n - 2; i++) {
          const a = rawIndices ? rawIndices[i]! : i;
          const b = rawIndices ? rawIndices[i + 1]! : i + 1;
          const c = rawIndices ? rawIndices[i + 2]! : i + 2;
          const swap = (i % 2 === 1) !== flipped;
          expanded[i * 3] = a;
          expanded[i * 3 + 1] = swap ? c : b;
          expanded[i * 3 + 2] = swap ? b : c;
        }
        indices = expanded;
      } else if (rawMode === 6) {
        // TRIANGLE_FAN
        mode = 'triangles';
        const n = rawIndices ? rawIndices.length : count;
        if (n < 3) continue;
        const expanded = new Uint32Array((n - 2) * 3);
        const first = rawIndices ? rawIndices[0]! : 0;
        for (let i = 1; i < n - 1; i++) {
          const b = rawIndices ? rawIndices[i]! : i;
          const c = rawIndices ? rawIndices[i + 1]! : i + 1;
          expanded[(i - 1) * 3] = first;
          expanded[(i - 1) * 3 + 1] = flipped ? c : b;
          expanded[(i - 1) * 3 + 2] = flipped ? b : c;
        }
        indices = expanded;
      } else if (rawMode === 1) {
        mode = 'lines';
      } else if (rawMode === 2 || rawMode === 3) {
        mode = 'lines';
        const n = rawIndices ? rawIndices.length : count;
        if (n < 2) continue;
        const segs = rawMode === 2 ? n : n - 1;
        const expanded = new Uint32Array(segs * 2);
        for (let i = 0; i < segs; i++) {
          expanded[i * 2] = rawIndices ? rawIndices[i]! : i;
          const next = (i + 1) % n;
          expanded[i * 2 + 1] = rawIndices ? rawIndices[next]! : next;
        }
        indices = expanded;
      } else if (rawMode === 0) {
        mode = 'points';
      } else {
        continue;
      }

      if (mode === 'triangles' && !normals) {
        normals = computeTriangleNormals(positions, indices, Boolean(indices));
      }

      const mat = prim.material !== undefined ? doc.materials?.[prim.material] : undefined;
      const pbr = mat?.pbrMetallicRoughness;
      const bcf = pbr?.baseColorFactor;
      const baseColor: [number, number, number, number] =
        bcf && bcf.length >= 4
          ? [bcf[0]!, bcf[1]!, bcf[2]!, bcf[3]!]
          : colors
            ? [1, 1, 1, 1]
            : [...DEFAULT_BASE_COLOR];
      const ef = mat?.emissiveFactor;
      const emissive: [number, number, number] =
        ef && ef.length >= 3 ? [ef[0]!, ef[1]!, ef[2]!] : [0, 0, 0];
      const texRef = pbr?.baseColorTexture?.index;
      const texSource = texRef !== undefined ? doc.textures?.[texRef]?.source : undefined;
      const textureIndex = texSource !== undefined ? (imageToTexture.get(texSource) ?? null) : null;

      meshes.push({
        mode,
        positions,
        normals,
        uvs,
        colors,
        indices,
        baseColor,
        emissive,
        metallic: pbr?.metallicFactor ?? 0.1,
        roughness: pbr?.roughnessFactor ?? 0.6,
        doubleSided: mat?.doubleSided ?? false,
        alphaMode: mat?.alphaMode ?? 'OPAQUE',
        alphaCutoff: mat?.alphaCutoff ?? 0.5,
        textureIndex,
      });
    }
  };

  const visitedNodes = new Set<number>();
  const traverse = (nodeIndex: number, parentMatrix: Mat4) => {
    if (visitedNodes.has(nodeIndex)) return;
    const node = doc.nodes?.[nodeIndex];
    if (!node) return;
    visitedNodes.add(nodeIndex);
    const local =
      node.matrix && node.matrix.length === 16
        ? Float64Array.from(node.matrix)
        : mat4FromTrs(node.translation, node.rotation, node.scale);
    const world = mat4Multiply(parentMatrix, local);
    if (node.mesh !== undefined) emitMesh(node.mesh, world);
    for (const child of node.children ?? []) traverse(child, world);
    visitedNodes.delete(nodeIndex);
  };

  const rootScene = doc.scenes?.[doc.scene ?? 0];
  if (rootScene?.nodes?.length) {
    const id = mat4Identity();
    for (const nodeIndex of rootScene.nodes) traverse(nodeIndex, id);
  } else if (doc.nodes?.length) {
    const id = mat4Identity();
    const childSet = new Set<number>();
    for (const node of doc.nodes) {
      for (const child of node.children ?? []) childSet.add(child);
    }
    for (let i = 0; i < doc.nodes.length; i++) {
      if (!childSet.has(i)) traverse(i, id);
    }
  } else if (doc.meshes?.length) {
    const id = mat4Identity();
    for (let i = 0; i < doc.meshes.length; i++) emitMesh(i, id);
  }

  return finalizeScene(format, meshes, textures, warnings);
}

function parseGlb(bytes: Uint8Array): ModelScene {
  if (bytes.byteLength < 20) throw new ModelParseError('invalid', 'GLB file is too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLength = view.getUint32(8, true);
  if (magic !== 0x46546c67) throw new ModelParseError('invalid', 'Invalid GLB magic header');
  if (version !== 2) throw new ModelParseError('invalid', `Unsupported GLB version ${version}`);
  if (totalLength > bytes.byteLength) throw new ModelParseError('invalid', 'Truncated GLB file');

  let offset = 12;
  let jsonChunk: Uint8Array | null = null;
  let binChunk: Uint8Array | null = null;
  while (offset + 8 <= totalLength) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > totalLength)
      throw new ModelParseError('invalid', 'Truncated GLB chunk');
    const slice = bytes.subarray(offset, offset + chunkLen);
    if (chunkType === 0x4e4f534a && !jsonChunk) jsonChunk = slice;
    else if (chunkType === 0x004e4942 && !binChunk) binChunk = slice;
    offset += chunkLen;
  }
  if (!jsonChunk) throw new ModelParseError('invalid', 'Missing GLB JSON chunk');
  let doc: GltfDocument;
  try {
    doc = JSON.parse(decodeUtf8(jsonChunk)) as GltfDocument;
  } catch {
    throw new ModelParseError('invalid', 'Malformed GLB JSON header');
  }
  return parseGltfDocument(doc, binChunk, 'glb');
}

function parseGltf(bytes: Uint8Array): ModelScene {
  let doc: GltfDocument;
  try {
    doc = JSON.parse(decodeUtf8(bytes)) as GltfDocument;
  } catch {
    throw new ModelParseError('invalid', 'Malformed glTF JSON file');
  }
  return parseGltfDocument(doc, null, 'gltf');
}

export function parseModel3D(bytes: Uint8Array, extension: string): ModelScene {
  if (!bytes.byteLength) throw new ModelParseError('empty', 'This 3D file is empty');
  const ext = extension.replace(/^\./, '').toLowerCase();
  switch (ext) {
    case 'glb':
      return parseGlb(bytes);
    case 'gltf':
      return parseGltf(bytes);
    case 'stl':
      return parseStl(bytes);
    case 'obj':
      return parseObj(bytes);
    case 'ply':
      return parsePly(bytes);
    default:
      throw new ModelParseError('invalid', `Unsupported 3D format: ${ext}`);
  }
}
