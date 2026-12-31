import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { compileGeometryDelivery } from '../lib/geometryDelivery.mjs';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture({ animated = false, blend = false, sharedRole = false } = {}) {
  const document = new Document();
  const buffer = document.createBuffer();
  const scene = document.createScene('Scene');
  const rgba = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i / 4) % 64;
    rgba[i + 1] = 87;
    rgba[i + 2] = 180;
    rgba[i + 3] = i % 16 ? 255 : 0;
  }
  const image = await sharp(rgba, { raw: { width: 64, height: 64, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
  const texture = document.createTexture('Alpha albedo').setImage(image).setMimeType('image/png');
  const material = document.createMaterial('Plant').setBaseColorTexture(texture).setAlphaMode(blend ? 'BLEND' : 'MASK')
    .setAlphaCutoff(0.31).setDoubleSided(true).setMetallicFactor(0.17);
  if (sharedRole) material.setNormalTexture(texture);
  const positions = [], normals = [], uv = [];
  for (let i = 0; i < 600; i++) {
    for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) {
      positions.push(x + (i % 20), y, 0);
      normals.push(0, 0, 1);
      uv.push(x, y);
    }
  }
  const accessor = (name, type, data) => document.createAccessor(name).setType(type).setArray(data).setBuffer(buffer);
  const primitive = document.createPrimitive().setMaterial(material)
    .setAttribute('POSITION', accessor('position', 'VEC3', Float32Array.from(positions)))
    .setAttribute('NORMAL', accessor('normal', 'VEC3', Float32Array.from(normals)))
    .setAttribute('TEXCOORD_0', accessor('uv', 'VEC2', Float32Array.from(uv)))
    .setIndices(accessor('indices', 'SCALAR', Uint32Array.from({ length: positions.length / 3 }, (_, i) => i)));
  const mesh = document.createMesh('mesh').addPrimitive(primitive);
  const node = document.createNode('Edit control').setExtras({ editControlId: 'g1' }).setMesh(mesh).setTranslation([1, 2, 3]);
  scene.addChild(node);
  if (animated) {
    const times = accessor('time', 'SCALAR', Float32Array.from({ length: 30 }, (_, i) => i));
    const values = accessor('values', 'VEC3', Float32Array.from({ length: 90 }, (_, i) => (i % 3) / 7));
    const sampler = document.createAnimationSampler().setInput(times).setOutput(values).setInterpolation('LINEAR');
    const channel = document.createAnimationChannel().setTargetNode(node).setTargetPath('translation').setSampler(sampler);
    document.createAnimation('Sway').addSampler(sampler).addChannel(channel);
  }
  return { bytes: Buffer.from(await io.writeBinary(document)), image, rgba };
}

const raw = accessor => Buffer.from(accessor.getArray().buffer, accessor.getArray().byteOffset, accessor.getArray().byteLength);
function byName(document) { return new Map(document.getRoot().listAccessors().map(accessor => [accessor.getName(), accessor])); }
async function decodedRGBA(texture) { return sharp(texture.getImage()).ensureAlpha().raw().toBuffer(); }
function triangles(document) {
  const primitive = document.getRoot().listMeshes()[0].listPrimitives()[0];
  const indices = primitive.getIndices().getArray();
  const keys = [];
  for (let i = 0; i < indices.length; i += 3) {
    const tri = [];
    for (let j = 0; j < 3; j++) {
      for (const semantic of primitive.listSemantics().sort()) {
        const attr = primitive.getAttribute(semantic);
        tri.push(raw(attr).subarray(indices[i + j] * attr.getElementSize() * attr.getComponentSize(), (indices[i + j] + 1) * attr.getElementSize() * attr.getComponentSize()).toString('hex'));
      }
    }
    keys.push(tri.join('|'));
  }
  return keys.sort();
}

test('exact delivery decodes identical indexed attributes, animation, control and source image', async () => {
  const source = await fixture({ animated: true });
  const delivery = await compileGeometryDelivery(source.bytes);
  assert.equal(delivery.receipt.accepted, true, delivery.receipt.reason);
  assert.equal(delivery.receipt.sourceSha256, hash(source.bytes));
  assert.equal(delivery.receipt.candidateSha256, hash(delivery.candidateBytes));
  assert.deepEqual(delivery.sourceBytes, source.bytes);
  assert.ok(delivery.receipt.requiredExtensions.includes('EXT_meshopt_compression'));
  const before = await io.readBinary(source.bytes);
  const after = await io.readBinary(delivery.candidateBytes);
  const candidate = byName(after);
  for (const [name, accessor] of byName(before)) {
    assert.deepEqual(raw(candidate.get(name)), raw(accessor), name);
    assert.equal(candidate.get(name).getComponentType(), accessor.getComponentType(), name);
  }
  assert.deepEqual(after.getRoot().listNodes()[0].getExtras(), { editControlId: 'g1' });
  assert.deepEqual(after.getRoot().listNodes()[0].getTranslation(), [1, 2, 3]);
  assert.equal(after.getRoot().listAnimations()[0].listChannels()[0].getTargetPath(), 'translation');
  assert.equal(after.getRoot().listMaterials()[0].getAlphaCutoff(), 0.31);
  assert.deepEqual(Buffer.from(after.getRoot().listTextures()[0].getImage()), source.image);
});

test('lossless WebP retains hidden RGB and alpha and preserves shared normal texture use', async () => {
  const source = await fixture({ sharedRole: true });
  const delivery = await compileGeometryDelivery(source.bytes, { profile: 'webp-lossless' });
  assert.equal(delivery.receipt.accepted, true, delivery.receipt.reason);
  const row = delivery.receipt.textures[0];
  assert.equal(row.changed, true, row.reason);
  assert.equal(row.exact, true);
  assert.equal(row.sourceRGBAHash, row.candidateRGBAHash);
  const doc = await io.readBinary(delivery.candidateBytes);
  assert.equal(doc.getRoot().listTextures()[0].getMimeType(), 'image/webp');
  assert.deepEqual(await decodedRGBA(doc.getRoot().listTextures()[0]), source.rgba);
  assert.equal(doc.getRoot().listMaterials()[0].getBaseColorTexture(), doc.getRoot().listMaterials()[0].getNormalTexture());
});

test('lossy WebP requires exclusively albedo and visual validation before selection', async () => {
  const shared = await fixture({ sharedRole: true });
  const held = await compileGeometryDelivery(shared.bytes, { profile: 'webp-quality', webpQuality: 60 });
  assert.equal(held.receipt.textures[0].changed, false);
  assert.match(held.receipt.textures[0].reason, /exclusively baseColorTexture/);
  const source = await fixture();
  const candidate = await compileGeometryDelivery(source.bytes, { profile: 'webp-quality', webpQuality: 60 });
  assert.equal(candidate.receipt.textures[0].changed, true, candidate.receipt.textures[0].reason);
  assert.equal(candidate.receipt.textures[0].alphaExact, true);
  assert.equal(candidate.receipt.requiresVisualGate, true);
  assert.deepEqual(candidate.bytes, source.bytes);
  const doc = await io.readBinary(candidate.candidateBytes);
  const pixels = await decodedRGBA(doc.getRoot().listTextures()[0]);
  for (let i = 3; i < pixels.length; i += 4) assert.equal(pixels[i], source.rgba[i]);
});

test('static cache profile welds complete tuples, preserves oriented triangles and holds for visual gate', async () => {
  const source = await fixture();
  const candidate = await compileGeometryDelivery(source.bytes, { profile: 'meshopt-cache' });
  assert.equal(candidate.receipt.cache.length, 1, candidate.receipt.reason);
  assert.ok(candidate.receipt.cache[0].candidateVertices < candidate.receipt.cache[0].sourceVertices);
  assert.equal(candidate.receipt.cache[0].candidateIndexBytes, 2);
  assert.deepEqual(candidate.bytes, source.bytes);
  assert.deepEqual(triangles(await io.readBinary(source.bytes)), triangles(await io.readBinary(candidate.candidateBytes)));
  for (const options of [{ animated: true }, { blend: true }]) {
    const protectedSource = await fixture(options);
    const held = await compileGeometryDelivery(protectedSource.bytes, { profile: 'meshopt-cache' });
    assert.equal(held.receipt.cache.length, 0);
  }
});

test('invalid binary returns original and unknown profile is rejected', async () => {
  const source = Buffer.from('invalid');
  const result = await compileGeometryDelivery(source);
  assert.equal(result.receipt.accepted, false);
  assert.deepEqual(result.bytes, source);
  await assert.rejects(compileGeometryDelivery(source, { profile: 'unknown' }), /Unknown geometry delivery profile/);
});
