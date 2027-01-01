import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { compileGeometryDelivery } from '../lib/geometryDelivery.mjs';
import { exportMorphiv } from '../lib/morphivExport.mjs';
import { MorphivWorkspace, readMorphivArchive } from '../lib/morphivWorkspace.mjs';
import { openAssetPrototype } from '../renderer/asset-prototype.mjs';
import { openMorphivArchive } from './morphiv-portable-reader.mjs';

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

test('Model Editor selects physical packing only for supported compact input and both portable readers restore exact bytes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'morphiv-physical-packing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = await fixture();
  const compact = await compileGeometryDelivery(source.bytes);
  assert.equal(compact.receipt.accepted, true, compact.receipt.reason);
  const workspace = new MorphivWorkspace(path.join(root, 'workspace'));
  for (const [label, bytes, profile] of [
    ['plain', source.bytes, 'hybrid-v1'],
    ['compact', compact.candidateBytes, 'physical-hybrid-v2']
  ]) {
    const created = await workspace.create({ name: label });
    const added = await workspace.add(created.document.id, created.document.revision, bytes, { name: label });
    const archive = path.join(root, `${label}.morphiv`);
    await workspace.save(added.document.id, added.document.revision, archive);
    const manifestBytes = await fs.readFile(path.join(archive, 'manifest.json'));
    const manifest = JSON.parse(manifestBytes);
    assert.equal(manifest.chunking, profile);
    const sourceId = added.document.sources[0].id;
    const sourceRep = manifest.representations.find(rep => rep.id === `source-${sourceId}`);
    const masterRep = manifest.representations.find(rep => rep.id === 'master');
    if (label === 'compact') {
      const imageHash = hash(source.image);
      assert.ok(sourceRep.chunks.some(chunk => chunk.hash === imageHash));
      assert.ok(masterRep.chunks.some(chunk => chunk.hash === imageHash));
    }
    const native = await readMorphivArchive(archive);
    assert.deepEqual(native.sources.get(sourceId), bytes);
    const browser = await openAssetPrototype(manifestBytes, blob => fs.readFile(path.join(archive, 'blobs', blob)));
    const portable = await openMorphivArchive(relative => fs.readFile(path.join(archive, relative)));
    for (const reader of [browser, portable]) {
      assert.deepEqual(Buffer.from(await reader.restore(sourceRep.id)), bytes);
      assert.deepEqual(Buffer.from(await reader.restore('master')), Buffer.from(native.preview.bytes));
    }
    assert.equal((await portable.verifyAll()).length, manifest.representations.length);
    const canonical = value => {
      if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
      if (value && typeof value === 'object') return '{'+Object.keys(value).sort().map(key =>
        JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
      return JSON.stringify(value);
    };
    const invalid = structuredClone(manifest);
    invalid.representations[0].hold = '  ';
    const {schema,version,assetId,name,representations} = invalid;
    invalid.contentRevision = hash(canonical({
      schema,version,assetId,name,representations:representations.map(({chunks,...rep})=>rep),assemblies:[]
    }));
    delete invalid.revision;
    invalid.revision = hash(canonical(invalid));
    for (const bad of [Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),manifestBytes]),
      Buffer.from(canonical(invalid)+'\n')]) {
      await fs.writeFile(path.join(archive,'manifest.json'),bad);
      await assert.rejects(readMorphivArchive(archive));
      await assert.rejects(openAssetPrototype(bad,blob => fs.readFile(path.join(archive,'blobs',blob))));
      await assert.rejects(openMorphivArchive(relative => fs.readFile(path.join(archive,relative))));
    }
    await fs.writeFile(path.join(archive,'manifest.json'),manifestBytes);
  }
});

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

test('desktop export publishes a verified compact companion and preserves the primary GLB', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'morphiv-compact-export-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = await fixture({ animated: true, blend: true });
  const snapshot = bytes => ({ document: { revision: 'fixture-revision' }, preview: { bytes } });
  const output = await exportMorphiv(snapshot(source.bytes), directory, 'glb');
  const ordinary = await fs.readFile(output.path);
  assert.equal(path.basename(output.path), 'model.glb');
  const receipt = JSON.parse(await fs.readFile(output.receiptPath, 'utf8'));
  assert.equal(receipt.output.sha256, hash(ordinary));
  const compact = receipt.output.evidence.compact;
  assert.equal(compact.status, 'saved');
  assert.equal(compact.verification.lossless, true);
  assert.equal(compact.verification.accessorExact, true);
  assert.ok(compact.verification.meshoptViews > 0);
  assert.equal(compact.file, 'model-compact.glb');
  const reduced = await fs.readFile(path.join(path.dirname(output.path), compact.file));
  assert.ok(reduced.length < ordinary.length);
  assert.equal(compact.sourceSha256, hash(ordinary));
  assert.equal(compact.sha256, hash(reduced));
  assert.equal(compact.byteSavings, ordinary.length - reduced.length);
  assert.ok(compact.requiredExtensions.includes('EXT_meshopt_compression'));
  const [before, after] = await Promise.all([io.readBinary(ordinary), io.readBinary(reduced)]);
  const decoded = byName(after);
  for (const [name, accessor] of byName(before)) {
    assert.deepEqual(raw(decoded.get(name)), raw(accessor), name);
  }
  assert.deepEqual(Buffer.from(after.getRoot().listTextures()[0].getImage()), source.image);
  assert.equal(after.getRoot().listMaterials()[0].getAlphaMode(), 'BLEND');
  assert.equal(after.getRoot().listAnimations()[0].listChannels()[0].getTargetPath(), 'translation');
  const tiny = new Document();
  const buffer = tiny.createBuffer();
  const positions = tiny.createAccessor().setType('VEC3').setArray(new Float32Array([0,0,0, 1,0,0, 0,1,0])).setBuffer(buffer);
  const mesh = tiny.createMesh().addPrimitive(tiny.createPrimitive().setAttribute('POSITION', positions));
  tiny.createScene().addChild(tiny.createNode().setMesh(mesh));
  const small = await exportMorphiv(snapshot(await io.writeBinary(tiny)), directory, 'glb');
  assert.equal(small.evidence.compact.status, 'unchanged');
  await assert.rejects(fs.access(path.join(path.dirname(small.path), 'model-compact.glb')), { code: 'ENOENT' });
  assert.ok((await fs.stat(small.path)).isFile());
});

test('failed optional compact write retains the valid ordinary desktop export', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'morphiv-compact-write-failure-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = await fixture();
  const write = fs.writeFile.bind(fs);
  t.mock.method(fs, 'writeFile', async (file, data, options) => {
    if (typeof file === 'string' && file.startsWith(directory + path.sep) && path.basename(file) === 'model-compact.glb.pending') {
      await write(file, Buffer.from('partial'), options);
      throw new Error('Planted compact write failure');
    }
    return write(file, data, options);
  });
  const output = await exportMorphiv({ document: { revision: 'fixture-revision' }, preview: { bytes: source.bytes } }, directory, 'glb');
  const standard = await fs.readFile(output.path);
  assert.equal(standard.length, output.bytes);
  assert.equal(output.evidence.compact.status, 'unavailable');
  assert.match(output.evidence.compact.reason, /Planted compact write failure/);
  assert.equal((await io.readBinary(standard)).getRoot().listMeshes().length, 1);
  const files = await fs.readdir(path.dirname(output.path));
  assert.deepEqual(files.sort(), ['master.glb', 'model.glb', 'receipt.json']);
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

function decodedGLBLayout(bytes) {
  const jsonLength = bytes.readUInt32LE(12);
  return { json: JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength)), binaryOffset: 28 + jsonLength };
}

test('final assembled meshopt readback measures new and retained compressed views and all accessors', async () => {
  const source = await fixture({ animated: true });
  const first = await compileGeometryDelivery(source.bytes);
  assert.equal(first.receipt.accepted, true, first.receipt.reason);
  const firstLayout = decodedGLBLayout(first.candidateBytes);
  assert.equal(first.receipt.finalReadback.accessors, firstLayout.json.accessors.length);
  assert.ok(first.receipt.geometry.length > 0);
  for (const row of first.receipt.geometry) {
    assert.equal(row.exact, true);
    assert.deepEqual(first.receipt.finalReadback.meshoptViews.find(view => view.bufferView === row.bufferView),
      { bufferView: row.bufferView, decodedHash: row.decodedHash });
  }
  const second = await compileGeometryDelivery(first.candidateBytes, { profile: 'webp-lossless' });
  assert.equal(second.receipt.accepted, true, second.receipt.reason);
  assert.equal(second.receipt.geometry.length, 0, 'meshopt views are retained rather than re-encoded');
  assert.deepEqual(second.receipt.finalReadback.meshoptViews, first.receipt.finalReadback.meshoptViews);
  assert.equal(second.receipt.finalReadback.accessors, firstLayout.json.accessors.length);
});

test('a planted final meshopt byte corruption falls back to the intact source', async t => {
  const source = await fixture({ animated: true });
  const baseline = await compileGeometryDelivery(source.bytes);
  assert.equal(baseline.receipt.accepted, true, baseline.receipt.reason);
  const { json, binaryOffset } = decodedGLBLayout(baseline.candidateBytes);
  await MeshoptDecoder.ready;
  let mutation;
  // Find a real encoded byte whose alteration still decodes but changes the
  // logical geometry hash. The corruption is applied only to the final GLB
  // BIN copy, after encoding and repacking have completed.
  for (const row of baseline.receipt.geometry) {
    const extension = json.bufferViews[row.bufferView].extensions.EXT_meshopt_compression;
    const original = baseline.candidateBytes.subarray(binaryOffset + (extension.byteOffset ?? 0),
      binaryOffset + (extension.byteOffset ?? 0) + extension.byteLength);
    for (let offset = 0; offset < original.length && !mutation; offset++) {
      const altered = Buffer.from(original);
      altered[offset] ^= 1;
      const decoded = Buffer.alloc(row.sourceBytes);
      try { MeshoptDecoder.decodeGltfBuffer(decoded, row.count, row.byteStride, altered, row.mode, 'NONE'); }
      catch { continue; }
      if (hash(decoded) !== row.decodedHash) {
        mutation = { bufferView: row.bufferView, offset, originalByte: original[offset] };
      }
    }
    if (mutation) break;
  }
  assert.ok(mutation, 'fixture must have a decodable corrupt-byte variant');
  const copy = Buffer.prototype.copy;
  let planted = false;
  t.mock.method(Buffer.prototype, 'copy', function (target, targetStart, ...args) {
    const count = copy.call(this, target, targetStart, ...args);
    if (!planted && Buffer.isBuffer(target) && target.length >= 28 &&
        target.readUInt32LE(0) === 0x46546c67 && targetStart === 28 + target.readUInt32LE(12)) {
      const layout = decodedGLBLayout(target);
      const extension = layout.json.bufferViews[mutation.bufferView].extensions.EXT_meshopt_compression;
      const position = layout.binaryOffset + (extension.byteOffset ?? 0) + mutation.offset;
      assert.equal(target[position], mutation.originalByte, 'corrupt the actual assembled encoded byte');
      target[position] ^= 1;
      planted = true;
    }
    return count;
  });
  const delivery = await compileGeometryDelivery(source.bytes);
  assert.equal(planted, true);
  assert.equal(delivery.receipt.accepted, false);
  assert.match(delivery.receipt.reason, /Intact source fallback: Final meshopt bufferView .* (decoded hash mismatch|could not be decoded)/);
  assert.equal(delivery.receipt.finalReadback, null);
  assert.deepEqual(delivery.bytes, source.bytes);
  assert.deepEqual(delivery.candidateBytes, source.bytes);
  assert.equal(delivery.receipt.candidateSha256, hash(source.bytes));
  assert.equal(delivery.receipt.candidateBytes, source.bytes.length);
});

test('corrupting the final accessor JSON falls back to the intact source', async t => {
  const source = await fixture();
  const copy = Buffer.prototype.copy;
  let planted = false;
  t.mock.method(Buffer.prototype, 'copy', function (target, targetStart, ...args) {
    const count = copy.call(this, target, targetStart, ...args);
    if (!planted && Buffer.isBuffer(target) && target.length >= 28 &&
        target.readUInt32LE(0) === 0x46546c67 && targetStart === 20) {
      const json = target.toString('utf8', 20, 20 + count);
      const accessors = json.indexOf('"accessors":');
      const field = json.indexOf('"count":', accessors);
      assert.ok(accessors >= 0 && field > accessors, 'fixture must contain an accessor count');
      const position = 20 + field + '"count":'.length;
      target[position] = target[position] === 0x31 ? 0x32 : 0x31;
      planted = true;
    }
    return count;
  });
  const delivery = await compileGeometryDelivery(source.bytes);
  assert.equal(planted, true);
  assert.equal(delivery.receipt.accepted, false);
  assert.match(delivery.receipt.reason, /Final GLB JSON and accessor definitions differ from assembly/);
  assert.equal(delivery.receipt.finalReadback, null);
  assert.deepEqual(delivery.candidateBytes, source.bytes);
  assert.deepEqual(delivery.bytes, source.bytes);
});
