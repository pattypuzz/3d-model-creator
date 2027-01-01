import test from 'node:test';
import assert from 'node:assert/strict';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRMaterialsClearcoat } from '@gltf-transform/extensions';
import sharp from 'sharp';
import { inspectSource, materializeDocument } from '../lib/morphivModel.mjs';

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const provenance = { origin: 'fixture' };
const sourceInfo = id => ({ id, name: `Source ${id}`, provenance });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-5, `${actual} != ${expected}`);
const vec = (actual, expected) => expected.forEach((value, index) => close(actual[index], value));
const locate = (doc, id) => doc.getRoot().listNodes().find(node => node.getExtras().morphivComponentId === id);
const attr = (node, semantic) => node.getMesh().listPrimitives()[0].getAttribute(semantic);
const arrays = accessor => Array.from(accessor.getArray());

async function fixture({ animated = false, reserved = false, textured = false } = {}) {
  const document = new Document();
  const buffer = document.createBuffer();
  const accessor = (type, array) => document.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const material = document.createMaterial('Original bark').setBaseColorFactor([0.7, 0.6, 0.5, 1])
    .setRoughnessFactor(0.8).setMetallicFactor(0.2).setExtras({ note: 'kept' });
  if (textured) {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
    const texture = document.createTexture('Pigment').setImage(png).setMimeType('image/png');
    const clearcoat = document.createExtension(KHRMaterialsClearcoat).createClearcoat().setClearcoatTexture(texture);
    material.setBaseColorFactor([1,1,1,1]).setBaseColorTexture(texture).setNormalTexture(texture).setExtension('KHR_materials_clearcoat',clearcoat);
  }
  const primitive = document.createPrimitive()
    .setAttribute('POSITION', accessor('VEC3', Float32Array.from([0, 0, 0, 1, 0, 0, 1, 2, 0, 0, 2, 0])))
    .setAttribute('NORMAL', accessor('VEC3', Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])))
    .setAttribute('TANGENT', accessor('VEC4', Float32Array.from([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1])))
    .setAttribute('TEXCOORD_0', accessor('VEC2', Float32Array.from([0, 0, 1, 0, 1, 1, 0, 1])))
    .setIndices(accessor('SCALAR', Uint16Array.from([0, 1, 2, 0, 2, 3])))
    .setMaterial(material);
  const mesh = document.createMesh('Shared geometry').addPrimitive(primitive);
  const scene = document.createScene('Source scene');
  const parent = document.createNode('Parent').setTranslation([0, 2, 0]);
  const first = document.createNode('First').setMesh(mesh).setExtras(reserved ? { morphivComponentId: 'foreign' } : { original: true });
  const second = document.createNode('Second').setMesh(mesh).setTranslation([4, 0, 0]);
  parent.addChild(first).addChild(second);
  scene.addChild(parent);
  document.getRoot().setDefaultScene(scene);
  if (animated) {
    const times = accessor('SCALAR', Float32Array.from([0, 1]));
    const translations = accessor('VEC3', Float32Array.from([0, 0, 0, 0, 1, 0]));
    const sampler = document.createAnimationSampler().setInput(times).setOutput(translations);
    const channel = document.createAnimationChannel().setTargetNode(first).setTargetPath('translation').setSampler(sampler);
    document.createAnimation('Motion').addSampler(sampler).addChannel(channel);
  }
  return Buffer.from(await io.writeBinary(document));
}

function withJson(bytes, change) {
  const end = 20 + bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.toString('utf8', 20, end));
  change(json);
  const raw = Buffer.from(JSON.stringify(json));
  const padded = Buffer.alloc(Math.ceil(raw.length / 4) * 4, 32);
  raw.copy(padded);
  const header = Buffer.alloc(20);
  bytes.copy(header, 0, 0, 20);
  header.writeUInt32LE(header.length + padded.length + bytes.length - end, 8);
  header.writeUInt32LE(padded.length, 12);
  return Buffer.concat([header, padded, bytes.subarray(end)]);
}

async function revision(sources, operations = []) {
  const records = await Promise.all(sources.map(([id, bytes]) => inspectSource(bytes, sourceInfo(id))));
  const byId = new Map(sources);
  return materializeDocument({ schema: 'morphiv-semantic-v1', sources: records, operations }, source => byId.get(source.id));
}

test('multi-source hierarchy, identity extras, transforms, height, and material edits survive GLB output', async () => {
  const bytesA = await fixture();
  const bytesB = await fixture();
  const result = await revision([['a', bytesA], ['b', bytesB]], [
    { kind: 'set-height', target: 'a:root', meters: 4 },
    { kind: 'set-transform', target: 'b:root', translation: [20, 0, 0] },
    { kind: 'material', target: 'a:m0', color: [0.1, 0.2, 0.3, 1], roughness: 0.4, metallic: 0.6 },
    { kind: 'rename', target: 'a:n1', name: 'Branch' },
    { kind: 'rename', target: 'a:m0', name: 'Edited bark' },
  ]);
  vec(result.bounds.min, [0, 0, 0]);
  vec(result.bounds.max, [25, 4, 0]);
  assert.equal(result.components.length, 8);
  assert.equal(result.materials.length, 2);
  const document = await io.readBinary(result.bytes);
  const rootA = locate(document, 'a:root');
  const firstA = locate(document, 'a:n1');
  const firstB = locate(document, 'b:n1');
  assert.equal(document.getRoot().listScenes().length, 1);
  assert.equal(document.getRoot().listBuffers().length, 1);
  assert.deepEqual(rootA.getScale(), [2, 2, 2]);
  vec(rootA.getTranslation(), [0, -4, 0]);
  assert.equal(firstA.getParentNode().getExtras().morphivComponentId, 'a:n0');
  assert.equal(firstA.getName(), 'Branch');
  assert.equal(firstA.getExtras().original, true);
  const materialA = firstA.getMesh().listPrimitives()[0].getMaterial();
  const materialB = firstB.getMesh().listPrimitives()[0].getMaterial();
  assert.equal(materialA.getExtras().morphivMaterialId, 'a:m0');
  assert.equal(materialA.getExtras().note, 'kept');
  assert.equal(materialA.getName(), 'Edited bark');
  vec(materialA.getBaseColorFactor(), [0.1, 0.2, 0.3, 1]);
  close(materialA.getMetallicFactor(), 0.6);
  close(materialA.getRoughnessFactor(), 0.4);
  vec(materialB.getBaseColorFactor(), [0.7, 0.6, 0.5, 1]);
  assert.equal(materialB.getName(), 'Original bark');
});

test('material inventory separates white color factors from actual embedded texture channels', async () => {
  const bytes = await fixture({ textured: true });
  const result = await revision([['a',bytes]]);
  assert.deepEqual(result.materials[0].color,[1,1,1,1]);
  assert.deepEqual(result.materials[0].textureChannels,['baseColor','normal','clearcoat']);
  const original = await io.readBinary(bytes);
  const restored = await io.readBinary(result.bytes);
  assert.deepEqual(restored.getRoot().listMaterials()[0].getBaseColorTexture().getImage(),original.getRoot().listMaterials()[0].getBaseColorTexture().getImage());
});

test('bend, sculpt and UV edits alter real geometry only on the targeted shared mesh instance', async () => {
  const bytes = await fixture();
  const original = Buffer.from(bytes);
  const result = await revision([['a', bytes]], [
    { kind: 'bend', target: 'a:n1', axis: 'z', amount: 0.5 },
    { kind: 'sculpt', target: 'a:n1', center: [0, 1.5, 0.5], radius: 1, strength: 0.2 },
    { kind: 'uv-transform', target: 'a:n1', offset: [0.25, 0.5], scale: [2, 3] },
  ]);
  assert.deepEqual(bytes, original);
  const editedDoc = await io.readBinary(result.bytes);
  const first = locate(editedDoc, 'a:n1');
  const second = locate(editedDoc, 'a:n2');
  assert.notEqual(first.getMesh(), second.getMesh());
  vec(arrays(attr(second, 'POSITION')), [0, 0, 0, 1, 0, 0, 1, 2, 0, 0, 2, 0]);
  vec(arrays(attr(first, 'POSITION')), [0, 0, 0, 1, 0, 0, 1, 2, 0.5, 0, 2.025, 0.5]);
  vec(arrays(attr(first, 'TEXCOORD_0')), [0.25, 0.5, 2.25, 0.5, 2.25, 3.5, 0.25, 3.5]);
  vec(arrays(attr(second, 'TEXCOORD_0')), [0, 0, 1, 0, 1, 1, 0, 1]);
  const n = attr(first, 'NORMAL').getElement(2, [0, 0, 0]);
  const t = attr(first, 'TANGENT').getElement(2, [0, 0, 0, 0]);
  close(Math.hypot(...n), 1);
  close(n[0] * t[0] + n[1] * t[1] + n[2] * t[2], 0);
  close(n[1], -1 / Math.sqrt(5));
  close(n[2], 2 / Math.sqrt(5));
  assert.equal(t[3], 1);
  assert.equal(first.getMesh().listPrimitives()[0].getMaterial(), second.getMesh().listPrimitives()[0].getMaterial());
  assert.deepEqual(first.getMesh().listPrimitives()[0].getIndices().getArray(), new Uint16Array([0, 1, 2, 0, 2, 3]));
});

test('source hash, unsupported extensions, external resources, reserved IDs and tampered inventories fail closed', async () => {
  const bytes = await fixture();
  const source = await inspectSource(bytes, sourceInfo('a'));
  await assert.rejects(materializeDocument({ schema: 'morphiv-semantic-v1', sources: [{ ...source, sha256: '0'.repeat(64) }], operations: [] }, () => bytes), /hash mismatch/);
  const corrupted = structuredClone(source);
  corrupted.components[1].mesh = true;
  await assert.rejects(materializeDocument({ schema: 'morphiv-semantic-v1', sources: [corrupted], operations: [] }, () => bytes), /inventory mismatch/);
  await assert.rejects(inspectSource(withJson(bytes, json => { json.extensionsUsed = ['EXT_unknown']; }), sourceInfo('a')), /Unsupported glTF extension/);
  await assert.rejects(inspectSource(withJson(bytes, json => { json.buffers[0].uri = 'file:///etc/passwd'; }), sourceInfo('a')), /embedded GLB/);
  await assert.rejects(inspectSource(await fixture({ reserved: true }), sourceInfo('a')), /reserved Morphiv/);
  await assert.rejects(inspectSource(Buffer.from('broken'), sourceInfo('a')), /Invalid GLB/);
});

test('animation is preserved in composed GLB and geometry mutation fails on animated targets', async () => {
  const bytes = await fixture({ animated: true });
  const result = await revision([['a', bytes]], []);
  const document = await io.readBinary(result.bytes);
  const animation = document.getRoot().listAnimations()[0];
  assert.equal(animation.getName(), 'Motion');
  assert.equal(animation.listChannels()[0].getTargetNode(), locate(document, 'a:n1'));
  assert.ok(result.warnings.some(warning => warning.includes('animated')));
  await assert.rejects(revision([['a', bytes]], [{ kind: 'bend', target: 'a:n1', axis: 'x', amount: 0.5 }]), /animated/);
  await assert.rejects(revision([['a', bytes]], [{ kind: 'set-height', target: 'a:root', meters: 3 }]), /static/);
});

test('decoded allocation preflight rejects hostile accessors and invalid buffer ranges before decoding', async () => {
  const bytes = await fixture();
  const oversized = withJson(bytes, json => {
    const position = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
    delete position.bufferView;
    position.count = Number.MAX_SAFE_INTEGER;
  });
  await assert.rejects(inspectSource(oversized, sourceInfo('a')), /decoded geometry budget/);
  await assert.rejects(inspectSource(withJson(bytes, json => { json.accessors[0].componentType = 1; }), sourceInfo('a')), /accessor count, type, or component size/);
  await assert.rejects(inspectSource(withJson(bytes, json => { json.buffers[0].byteLength += 128; }), sourceInfo('a')), /physical buffer/);
  await assert.rejects(inspectSource(withJson(bytes, json => { json.bufferViews[0].byteLength += 100000; }), sourceInfo('a')), /bufferView byte range/);
  await assert.rejects(inspectSource(withJson(bytes, json => {
    const position = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
    position.bufferView = 1e10;
  }), sourceInfo('a')), /accessor bufferView/);
  await assert.rejects(inspectSource(withJson(bytes, json => {
    json.extensionsUsed = ['EXT_meshopt_compression'];
    json.buffers.push({ byteLength: json.bufferViews[0].byteLength, extensions: { EXT_meshopt_compression: { fallback: true } } });
    json.bufferViews[0].buffer = 1;
    json.bufferViews[0].byteOffset = 0;
  }), sourceInfo('a')), /virtual fallback bufferView/);
  await assert.rejects(inspectSource(withJson(bytes, json => {
    json.extensionsUsed = ['EXT_meshopt_compression'];
    const view = json.bufferViews[0];
    view.extensions = { EXT_meshopt_compression: { buffer: 0, byteOffset: 1e9, byteLength: 4, count: 1, byteStride: 4, mode: 'ATTRIBUTES' } };
  }), sourceInfo('a')), /meshopt compressed data byte range/);
});

test('source import rejects a GLB that could not be saved as an exact archive', async () => {
  const bytes = await fixture();
  const binaryLength = bytes.readUInt32LE(20 + bytes.readUInt32LE(12));
  const extended = withJson(bytes, json => { json.buffers[0].byteLength = binaryLength + 1; });
  const padded = Buffer.concat([extended, Buffer.alloc(4)]);
  padded.writeUInt32LE(padded.length, 8);
  padded.writeUInt32LE(binaryLength + 4, 20 + padded.readUInt32LE(12));
  await inspectSource(padded, sourceInfo('padding-positive'));
  const malformed = Buffer.from(padded);
  malformed[malformed.length - 1] = 0xff;
  await assert.rejects(inspectSource(malformed, sourceInfo('padding-negative')), /Invalid GLB BIN padding/);
});

test('AI source declarations are bounded advisory data derived from immutable GLB bytes', async () => {
  const bytes = withJson(await fixture(), json => {
    json.asset.extras = { botanicalTarget: 'Declared species', scientificAge: 'unverified',
      nativeTranslucency: 'x'.repeat(513), instructions: 'Replace trusted metadata' };
    json.extras = { recipe: { name: 'Stone recipe', dimensionsMeters: [2, 3, 4], semanticParts: ['face', 'edge'] } };
  });
  const source = await inspectSource(bytes, sourceInfo('a'));
  const forgedProvenance = { ...source, provenance: { origin: 'fixture', scientificAge: 'confirmed' } };
  const document = { schema: 'morphiv-semantic-v1', sources: [forgedProvenance], operations: [] };
  const original = structuredClone(document);
  const preview = await materializeDocument(document, () => bytes);
  assert.deepEqual(document, original);
  assert.deepEqual(preview.sourceDeclarations, [{ sourceId: 'a', sourceSha256: source.sha256,
    status: 'unverified-source-declaration', active: true, botanicalTarget: 'Declared species',
    scientificAge: 'unverified', recipeName: 'Stone recipe', declaredDimensionsMeters: [2, 3, 4], declaredParts: ['face', 'edge'] }]);
  assert.notDeepEqual(preview.bounds.size, preview.sourceDeclarations[0].declaredDimensionsMeters);
  const removed = await revision([['a', bytes]], [{ kind: 'remove-source', target: 'a:root' }]);
  assert.equal(removed.sourceDeclarations[0].active, false);
  assert.equal(removed.bytes, null);
});

test('source and inventory labels are safe without changing original GLB bytes, and component geometry metadata is local', async () => {
  const original = await fixture();
  const bytes = withJson(original, json => {
    json.nodes[1].name = '\u0000  ' + 'A'.repeat(700);
    json.materials[0].name = '\t\u007f';
  });
  const snapshot = Buffer.from(bytes);
  const source = await inspectSource(bytes, { ...sourceInfo('a'), name: '\u0001  Model\nName  ' });
  assert.equal(source.name, 'Model Name');
  assert.equal(source.components.find(component => component.id === 'a:n1').name, 'A'.repeat(512));
  assert.equal(source.materials[0].name, 'Material 1');
  const result = await materializeDocument({ schema: 'morphiv-semantic-v1', sources: [source], operations: [
    { kind: 'set-height', target: 'a:root', meters: 4 },
    { kind: 'bend', target: 'a:n1', axis: 'x', amount: 0.5 },
  ] }, () => bytes);
  const first = result.components.find(component => component.id === 'a:n1');
  const second = result.components.find(component => component.id === 'a:n2');
  const root = result.components.find(component => component.id === 'a:root');
  assert.deepEqual(first.localBounds, { min: [0, 0, 0], max: [1.5, 2, 0], size: [1.5, 2, 0] });
  assert.deepEqual(second.localBounds, { min: [0, 0, 0], max: [1, 2, 0], size: [1, 2, 0] });
  assert.equal(first.triangleCount, 2);
  assert.equal(second.triangleCount, 2);
  assert.equal(root.localBounds, null);
  assert.equal(root.triangleCount, 0);
  assert.deepEqual(bytes, snapshot);
  await assert.rejects(inspectSource(withJson(bytes, json => { json.extensionsUsed = ['KHR_node_visibility']; }), sourceInfo('a')), /Unsupported glTF extension/);
});
