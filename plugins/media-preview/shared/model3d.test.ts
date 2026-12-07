import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesToBase64 } from './media';
import { ModelParseError, parseModel3D } from './model3d';

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function buildBinaryStl(headerPrefix = 'binary'): Uint8Array {
  const buf = new ArrayBuffer(84 + 50);
  const bytes = new Uint8Array(buf);
  bytes.set(utf8(headerPrefix).subarray(0, 80), 0);
  const view = new DataView(buf);
  view.setUint32(80, 1, true);
  // Zero normal forces cross-product normal computation
  view.setFloat32(84 + 12, 0, true);
  view.setFloat32(84 + 16, 0, true);
  view.setFloat32(84 + 20, 0, true);
  view.setFloat32(84 + 24, 2, true);
  view.setFloat32(84 + 28, 0, true);
  view.setFloat32(84 + 32, 0, true);
  view.setFloat32(84 + 36, 0, true);
  view.setFloat32(84 + 40, 2, true);
  view.setFloat32(84 + 44, 0, true);
  return bytes;
}

function buildGlb(doc: Record<string, unknown>, bin?: Uint8Array): Uint8Array {
  const rawJson = utf8(JSON.stringify(doc));
  const jsonPad = (4 - (rawJson.length % 4)) % 4;
  const jsonLen = rawJson.length + jsonPad;
  const binPad = bin ? (4 - (bin.length % 4)) % 4 : 0;
  const binLen = bin ? bin.length + binPad : 0;
  const total = 12 + 8 + jsonLen + (bin ? 8 + binLen : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(rawJson, 20);
  for (let i = 0; i < jsonPad; i++) out[20 + rawJson.length + i] = 0x20;
  if (bin) {
    const off = 20 + jsonLen;
    view.setUint32(off, binLen, true);
    view.setUint32(off + 4, 0x004e4942, true);
    out.set(bin, off + 8);
  }
  return out;
}

test('parses binary STL including files whose header starts with "solid "', () => {
  const scene = parseModel3D(buildBinaryStl('solid deceptive binary'), 'stl');
  assert.equal(scene.format, 'stl');
  assert.equal(scene.stats.triangles, 1);
  assert.equal(scene.stats.vertices, 3);
  assert.deepEqual(Array.from(scene.meshes[0]!.normals!.subarray(0, 3)), [0, 0, 1]);
  assert.deepEqual(scene.bounds.min, [0, 0, 0]);
  assert.deepEqual(scene.bounds.max, [2, 2, 0]);
});

test('parses ASCII STL with computed normals', () => {
  const ascii = `solid tri
facet normal 0 0 0
  outer loop
    vertex 0 0 0
    vertex 1 0 0
    vertex 0 0 1
  endloop
endfacet
endsolid tri`;
  const scene = parseModel3D(utf8(ascii), '.STL');
  assert.equal(scene.stats.triangles, 1);
  assert.deepEqual(Array.from(scene.meshes[0]!.normals!.subarray(0, 3)), [0, -1, 0]);
});

test('parses OBJ quads, negative indices, vertex colors, and polylines', () => {
  const obj = `
# sample quad + vertex colors
v 0 0 0 255 0 0
v 1 0 0 0 255 0
v 1 1 0 0 0 255
v 0 1 0 255 255 0
f -4 -3 -2 -1
l 1 3
`;
  const scene = parseModel3D(utf8(obj), 'obj');
  assert.equal(scene.format, 'obj');
  assert.equal(scene.stats.triangles, 2);
  assert.equal(scene.stats.lines, 1);
  assert.ok(scene.meshes[0]!.colors);
  assert.equal(scene.meshes[0]!.colors![0], 1);
  assert.equal(scene.meshes[0]!.colors![1], 0);
});

test('parses ASCII PLY mesh and binary little-endian PLY point cloud with colors', () => {
  const asciiPly = `ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
element face 1
property list uchar int vertex_indices
end_header
0 0 0
1 0 0
0 1 0
3 0 1 2
`;
  const meshScene = parseModel3D(utf8(asciiPly), 'ply');
  assert.equal(meshScene.stats.triangles, 1);
  assert.ok(meshScene.meshes[0]!.normals);

  const header = utf8(
    'ply\nformat binary_little_endian 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n',
  );
  const body = new Uint8Array(2 * 15);
  const view = new DataView(body.buffer);
  view.setFloat32(0, 1, true);
  view.setFloat32(4, 2, true);
  view.setFloat32(8, 3, true);
  body[12] = 255;
  body[13] = 128;
  body[14] = 0;
  view.setFloat32(15, -1, true);
  view.setFloat32(19, 0, true);
  view.setFloat32(23, 0, true);
  body[27] = 0;
  body[28] = 255;
  body[29] = 255;
  const full = new Uint8Array(header.length + body.length);
  full.set(header, 0);
  full.set(body, header.length);
  const cloud = parseModel3D(full, 'ply');
  assert.equal(cloud.stats.points, 2);
  assert.equal(cloud.meshes[0]!.mode, 'points');
  assert.equal(cloud.meshes[0]!.colors![0], 1);
});

test('parses GLB with node transform, indexed geometry, PBR material, and embedded texture', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const bin = new Uint8Array(positions.byteLength + 8 + fakePng.byteLength);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), positions.byteLength);
  bin.set(fakePng, positions.byteLength + 8);

  const glb = buildGlb(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [10, 0, 0], scale: [2, 2, 2] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
      materials: [
        {
          pbrMetallicRoughness: {
            baseColorFactor: [0.2, 0.5, 0.9, 1],
            metallicFactor: 0.4,
            roughnessFactor: 0.3,
            baseColorTexture: { index: 0 },
          },
          doubleSided: true,
        },
      ],
      textures: [{ source: 0 }],
      images: [{ bufferView: 2, mimeType: 'image/png' }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
        { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
        { buffer: 0, byteOffset: positions.byteLength + 8, byteLength: fakePng.byteLength },
      ],
      buffers: [{ byteLength: bin.byteLength }],
    },
    bin,
  );

  const scene = parseModel3D(glb, 'glb');
  assert.equal(scene.format, 'glb');
  assert.equal(scene.stats.triangles, 1);
  assert.equal(scene.textures.length, 1);
  assert.equal(scene.meshes[0]!.textureIndex, 0);
  assert.deepEqual(scene.bounds.min, [10, 0, 0]);
  assert.deepEqual(scene.bounds.max, [12, 2, 0]);
});

test('parses embedded glTF data URIs and reports external buffers or Draco compression clearly', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const dataUri = `data:application/octet-stream;base64,${bytesToBase64(new Uint8Array(positions.buffer))}`;
  const embedded = {
    asset: { version: '2.0' },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }],
    buffers: [{ uri: dataUri, byteLength: positions.byteLength }],
    images: [{ uri: 'diffuse.png' }],
  };
  const scene = parseModel3D(utf8(JSON.stringify(embedded)), 'gltf');
  assert.equal(scene.stats.triangles, 1);
  assert.deepEqual(scene.warnings, ['external-textures-skipped']);

  const externalBin = {
    asset: { version: '2.0' },
    buffers: [{ uri: 'model.bin', byteLength: 36 }],
  };
  assert.throws(
    () => parseModel3D(utf8(JSON.stringify(externalBin)), 'gltf'),
    (err: unknown) => err instanceof ModelParseError && err.code === 'external-resources',
  );

  const draco = {
    asset: { version: '2.0' },
    extensionsRequired: ['KHR_draco_mesh_compression'],
  };
  assert.throws(
    () => parseModel3D(utf8(JSON.stringify(draco)), 'gltf'),
    (err: unknown) => err instanceof ModelParseError && err.code === 'unsupported-compression',
  );
});

test('rejects empty and corrupted 3D files cleanly', () => {
  assert.throws(
    () => parseModel3D(new Uint8Array(0), 'glb'),
    (err: unknown) => err instanceof ModelParseError && err.code === 'empty',
  );
  assert.throws(
    () => parseModel3D(utf8('not a glb'), 'glb'),
    (err: unknown) => err instanceof ModelParseError && err.code === 'invalid',
  );
});
