import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import sharp from 'sharp';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { SRGBColorSpace, NoColorSpace } from 'three';
import { compileExactImageDedup } from '../lib/morphivImageDedup.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const align = size => Math.ceil(size / 4) * 4;
const png = background => sharp({ create: { width: 16, height: 16, channels: 4, background } }).png().toBuffer();
const floats = values => Buffer.from(new Float32Array(values).buffer);
function writeGLB(json, payloads) {
  const size = payloads.reduce((sum, bytes) => sum + align(bytes.length), 0);
  const binary = Buffer.alloc(size);
  let offset = 0;
  json.bufferViews = payloads.map(bytes => { const view = { buffer: 0, byteOffset: offset, byteLength: bytes.length }; bytes.copy(binary, offset); offset += align(bytes.length); return view; });
  json.buffers = [{ byteLength: size }];
  const data = Buffer.from(JSON.stringify(json)), jsonSize = align(data.length), output = Buffer.alloc(28 + jsonSize + size);
  output.writeUInt32LE(0x46546c67, 0); output.writeUInt32LE(2, 4); output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(jsonSize, 12); output.writeUInt32LE(0x4e4f534a, 16); output.fill(32, 20, 20 + jsonSize); data.copy(output, 20);
  output.writeUInt32LE(size, 20 + jsonSize); output.writeUInt32LE(0x004e4942, 24 + jsonSize); binary.copy(output, 28 + jsonSize);
  return output;
}
const readJSON = bytes => JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)));
function view(bytes, index) {
  const json = readJSON(bytes), data = json.bufferViews[index], start = 28 + bytes.readUInt32LE(12) + (data.byteOffset ?? 0);
  return bytes.subarray(start, start + data.byteLength);
}
async function fixture({ distinct = false, extension = false, accessorOverlap = false, opaqueReference = false, sameSampler, sameRole = false, unusedBridge = false, forceAlias = false } = {}) {
  const first = await png({ r: 63, g: 145, b: 89, alpha: 1 });
  const second = distinct ? await png({ r: 88, g: 17, b: 92, alpha: 1 }) : first;
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Retained node', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    accessors: [
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 2, 0],
        sparse: { count: 1, indices: { bufferView: 3, componentType: 5121 }, values: { bufferView: 4 } } },
      { bufferView: 5, componentType: 5126, count: 3, type: 'VEC2' },
    ],
    images: [{ name: 'Base image', bufferView: 0, mimeType: 'image/png' }, { name: 'Normal image', bufferView: 1, mimeType: 'image/png' }],
    textures: [{ source: 0, sampler: 0 }, { source: 1, sampler: 1 }],
    samplers: [{ wrapS: 33071 }, { wrapS: 10497 }],
    materials: [{ name: 'Retained material', pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 1 } }],
  };
  if (extension) { json.extensionsUsed = ['VENDOR_unknown']; json.extensions = { VENDOR_unknown: { bufferView: 1 } }; }
  if (opaqueReference) json.extras = { opaque: { bufferView: 1 } };
  if (accessorOverlap) json.accessors.push({ bufferView: 1, componentType: 5121, type: 'SCALAR', count: 1 });
  if (sameSampler === 'explicit') json.textures[1].sampler = json.textures[0].sampler;
  if (sameSampler === 'omitted') for (const texture of json.textures) delete texture.sampler;
  if (sameRole) {
    delete json.materials[0].normalTexture;
    json.materials.push({ name: 'Another base', pbrMetallicRoughness: { baseColorTexture: { index: 1 } } });
  }
  const payloads = [first, second, floats([0, 0, 0, 1, 0, 0, 0, 1, 0]), Buffer.from([2]), floats([0, 2, 0]), floats([0, 0, 1, 0, 0, 1])];
  if (unusedBridge) {
    for (const accessor of json.accessors) for (const reference of [accessor, accessor.sparse?.indices, accessor.sparse?.values]) if (reference?.bufferView !== undefined) reference.bufferView++;
    for (const image of json.images) image.bufferView++;
    for (const texture of json.textures) texture.source++;
    json.images.unshift({ name: 'Unused original', bufferView: 0, mimeType: 'image/png' });
    payloads.unshift(first);
  }
  if (forceAlias) json.images[1].bufferView = json.images[0].bufferView;
  return writeGLB(json, payloads);
}

async function decodedEqual(source, candidate) {
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const [old, next] = await Promise.all([source, candidate].map(bytes => io.readBinary(bytes)));
  const arrays = doc => doc.getRoot().listAccessors().map(accessor => ({ type: accessor.getType(), component: accessor.getComponentType(), values: Array.from(accessor.getArray()) }));
  assert.deepEqual(arrays(old), arrays(next));
  const images = doc => doc.getRoot().listTextures().map(texture => ({ name: texture.getName(), mime: texture.getMimeType(), bytes: sha(texture.getImage()) }));
  assert.deepEqual(images(old), images(next));
  assert.deepEqual(images(old).length, 2);
  assert.deepEqual(arrays(old)[0].values, [0, 0, 0, 1, 0, 0, 0, 2, 0]);
}

test('identical image payloads consolidate without changing roles, sampler IDs, sparse accessors or identities', async () => {
  const source = await fixture(), result = compileExactImageDedup(source), before = readJSON(source), after = readJSON(result.bytes);
  assert.equal(result.receipt.accepted, true);
  assert.equal(after.bufferViews.length, before.bufferViews.length - 1);
  assert.equal(after.images[0].bufferView, after.images[1].bufferView);
  assert.deepEqual(after.images.map(image => image.name), before.images.map(image => image.name));
  for (const field of ['nodes', 'meshes', 'samplers', 'textures', 'materials', 'scenes']) assert.deepEqual(after[field], before[field]);
  assert.equal(after.accessors[0].bufferView, before.accessors[0].bufferView - 1);
  assert.equal(after.accessors[0].sparse.indices.bufferView, before.accessors[0].sparse.indices.bufferView - 1);
  assert.equal(after.accessors[0].sparse.values.bufferView, before.accessors[0].sparse.values.bufferView - 1);
  assert.deepEqual(view(source, before.images[1].bufferView), view(result.bytes, after.images[1].bufferView));
  assert.equal(result.receipt.verifiedViews, before.bufferViews.length);
  assert.deepEqual(result.receipt.requiredExtensions, []);
  await decodedEqual(source, result.bytes);
});

test('unrecognized extensions and references, no duplicates, and cross-used image/accessor views fall back intact', async () => {
  for (const options of [{ extension: true }, { opaqueReference: true }, { distinct: true }, { accessorOverlap: true }]) {
    const source = await fixture(options), result = compileExactImageDedup(source);
    assert.equal(result.receipt.accepted, false, JSON.stringify(options));
    assert.ok(Buffer.from(result.bytes).equals(source));
    assert.equal(result.receipt.candidateSha256, sha(source));
  }
});

// Use the real Three r160 GLTFLoader image decoding/cache and material
// assignment path. Node supplies the browser bitmap boundary via Sharp,
// without replacing the loader's texture cache or colorSpace behavior.
async function threeColorSpaces(bytes) {
  const savedSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const savedBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  try {
    globalThis.self = globalThis;
    globalThis.createImageBitmap = async blob => {
      const { data, info } = await sharp(Buffer.from(await blob.arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return { data, width: info.width, height: info.height };
    };
    const array = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const model = await new GLTFLoader().parseAsync(array, '');
    let material;
    model.scene.traverse(node => { if (node.isMesh) material = node.material; });
    assert.ok(material?.map && material?.normalMap, 'GLTFLoader loaded both role textures');
    assert.ok(material.map.image?.data && material.normalMap.image?.data, 'Decoded role pixels available');
    return { shared: material.map === material.normalMap, color: material.map.colorSpace, normal: material.normalMap.colorSpace };
  } finally {
    if (savedSelf) Object.defineProperty(globalThis, 'self', savedSelf); else delete globalThis.self;
    if (savedBitmap) Object.defineProperty(globalThis, 'createImageBitmap', savedBitmap); else delete globalThis.createImageBitmap;
  }
}

test('same explicit or omitted sampler never aliases base color and normal image payloads', async () => {
  for (const sameSampler of ['explicit', 'omitted']) {
    const source = await fixture({ sameSampler }), result = compileExactImageDedup(source);
    assert.equal(result.receipt.accepted, false);
    assert.ok(result.bytes.equals(source));
    const original = await threeColorSpaces(source);
    assert.deepEqual(original, { shared: false, color: SRGBColorSpace, normal: NoColorSpace });
    // Negative control proves the actual bundled loader would corrupt role
    // interpretation if the two views were accidentally consolidated.
    const bad = await threeColorSpaces(await fixture({ sameSampler, forceAlias: true }));
    assert.deepEqual(bad, { shared: true, color: SRGBColorSpace, normal: SRGBColorSpace });
  }
});

test('distinct-sampler color and data aliases preserve Three loader role colorSpaces', async () => {
  const source = await fixture(), result = compileExactImageDedup(source);
  assert.equal(result.receipt.accepted, true);
  const before = await threeColorSpaces(source), after = await threeColorSpaces(result.bytes);
  assert.deepEqual(before, { shared: false, color: SRGBColorSpace, normal: NoColorSpace });
  assert.deepEqual(after, before);
});

test('same-sampler same-role repeats consolidate; unused canonical cannot bridge conflicting roles', async () => {
  for (const sameSampler of ['explicit', 'omitted']) {
    const repeat = compileExactImageDedup(await fixture({ sameSampler, sameRole: true }));
    assert.equal(repeat.receipt.accepted, true);
    assert.equal(readJSON(repeat.bytes).images[0].bufferView, readJSON(repeat.bytes).images[1].bufferView);
    const bridge = compileExactImageDedup(await fixture({ sameSampler, unusedBridge: true }));
    assert.equal(bridge.receipt.accepted, true);
    const images = readJSON(bridge.bytes).images;
    assert.equal(images[0].bufferView, images[1].bufferView);
    assert.notEqual(images[1].bufferView, images[2].bufferView);
    assert.deepEqual(await threeColorSpaces(bridge.bytes), { shared: false, color: SRGBColorSpace, normal: NoColorSpace });
  }
});

test('normal delivery worker selects an exact smaller candidate bound to original source bytes', async () => {
  const source = await fixture();
  const result = await new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../lib/morphivDeliveryWorker.mjs', import.meta.url), { workerData: { bytes: source } });
    worker.once('message', resolve); worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(new Error(`Worker exited ${code}`)); });
  });
  assert.ok(!result.error, result.error);
  const bytes = Buffer.from(result.bytes), receipt = result.receipt;
  assert.equal(receipt.accepted, true); assert.match(receipt.profile, /^exact-image-dedup/);
  assert.equal(receipt.sourceSha256, sha(source)); assert.equal(receipt.candidateSha256, sha(bytes));
  assert.equal(receipt.byteSavings, source.length - bytes.length);
  assert.ok(receipt.byteSavings > 0); assert.equal(receipt.requiresVisualGate, false); assert.equal(receipt.accessorExact, true);
  await decodedEqual(source, bytes);
});
