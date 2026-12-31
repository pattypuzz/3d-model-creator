import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { DEFAULTS, optimizeGlb } from '../lib/optimize.mjs';

function pngChunk(type, data) {
  const name = Buffer.from(type);
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([name, data])) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE((~crc) >>> 0);
  return Buffer.concat([header, name, data, trailer]);
}

function alphaTexture() {
  const width = 512;
  const height = 256;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = 1 + width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 4;
      pixels.set([56, 120, 72, (x + y) % 31 < 15 ? 255 : 0], offset);
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]);
}

function curvedMesh(document, buffer, material, name) {
  const segments = 64;
  const positions = [], normals = [], uvs = [], indices = [], border = [];
  for (let y = 0; y <= segments; y++) {
    for (let x = 0; x <= segments; x++) {
      const angle = (x / segments - 0.5) * 1.4;
      const position = [Math.sin(angle), y / segments, Math.cos(angle)];
      positions.push(...position);
      normals.push(Math.sin(angle), 0, Math.cos(angle));
      uvs.push(x / segments, y / segments);
      if (x === 0 || y === 0 || x === segments || y === segments) border.push(new Float32Array(position).join(','));
    }
  }
  for (let y = 0; y < segments; y++) {
    for (let x = 0; x < segments; x++) {
      const a = y * (segments + 1) + x, b = a + segments + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const accessor = (type, values, ArrayType = Float32Array) => document.createAccessor().setType(type)
    .setArray(new ArrayType(values)).setBuffer(buffer);
  const primitive = document.createPrimitive().setAttribute('POSITION', accessor('VEC3', positions))
    .setAttribute('NORMAL', accessor('VEC3', normals)).setAttribute('TEXCOORD_0', accessor('VEC2', uvs))
    .setIndices(accessor('SCALAR', indices, Uint16Array)).setMaterial(material);
  return { mesh: document.createMesh(name).addPrimitive(primitive), primitive, border };
}

async function io() {
  await MeshoptDecoder.ready;
  return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({'meshopt.decoder': MeshoptDecoder});
}

function fixture() {
  const document = new Document();
  const buffer = document.createBuffer();
  const image = alphaTexture();
  const texture = document.createTexture('Original Alpha').setImage(image).setMimeType('image/png');
  const material = document.createMaterial('Masked').setBaseColorTexture(texture).setAlphaMode('MASK')
    .setAlphaCutoff(0.42).setDoubleSided(true);
  const scene = document.createScene();
  return { document, buffer, material, scene, image };
}

test('detail profile simplifies a curved alpha-masked surface while retaining its exact boundary and original RGBA image', async () => {
  const { document, buffer, material, scene, image } = fixture();
  const { mesh, border } = curvedMesh(document, buffer, material, 'Curved Leaf');
  const root = document.createNode('Parent').setTranslation([2, 0, 0]);
  const child = document.createNode('Leaf').setMesh(mesh);
  root.addChild(child);
  scene.addChild(root);
  const reader = await io();
  const input = await reader.writeBinary(document);
  const result = await optimizeGlb(input, {detailPreserving: true});
  assert.equal(DEFAULTS.textureSize, 256);
  assert.equal(DEFAULTS.simplifyError, 0.0015);
  assert.ok(result.after.triangles < result.before.triangles);
  assert.equal(result.detail.simplifiedPrimitives, 1);
  const restored = await reader.readBinary(result.bytes);
  const restoredRoot = restored.getRoot().listNodes().find(node => node.getName() === 'Parent');
  assert.deepEqual(restoredRoot.getTranslation(), [2, 0, 0]);
  assert.equal(restoredRoot.listChildren()[0].getName(), 'Leaf');
  const primitive = restoredRoot.listChildren()[0].getMesh().listPrimitives()[0];
  const positions = primitive.getAttribute('POSITION').getArray();
  assert.ok(positions instanceof Float32Array);
  const actual = new Set();
  for (let i = 0; i < positions.length; i += 3) actual.add(positions.subarray(i, i + 3).join(','));
  for (const point of border) assert.ok(actual.has(point), `Missing locked border position ${point}`);
  const actualMaterial = primitive.getMaterial();
  assert.equal(actualMaterial.getAlphaMode(), 'MASK');
  assert.equal(actualMaterial.getAlphaCutoff(), 0.42);
  assert.equal(actualMaterial.getDoubleSided(), true);
  const actualTexture = actualMaterial.getBaseColorTexture();
  assert.deepEqual(actualTexture.getSize(), [512, 256]);
  assert.deepEqual(Buffer.from(actualTexture.getImage()), image);
});

// The lossless meshopt triangle codec may cyclically rotate a triangle's indices.
function orientedTriangles(indices) {
  const triangles = [];
  for (let i = 0; i < indices.length; i += 3) {
    const triple = Array.from(indices.subarray(i, i + 3));
    const start = triple.indexOf(Math.min(...triple));
    triangles.push([triple[start], triple[(start + 1) % 3], triple[(start + 2) % 3]]);
  }
  return triangles;
}

test('detail profile retains animated subtree geometry, morph data and animation keyframes', async () => {
  const { document, buffer, material, scene } = fixture();
  const { mesh, primitive } = curvedMesh(document, buffer, material, 'Animated Leaf');
  const parent = document.createNode('Animated Parent');
  const child = document.createNode('Animated Child').setMesh(mesh);
  parent.addChild(child);
  scene.addChild(parent);
  const inputPositions = primitive.getAttribute('POSITION').getArray().slice();
  const inputIndices = primitive.getIndices().getArray().slice();
  const targetValues = new Float32Array(inputPositions.length);
  targetValues[2] = 0.1;
  primitive.addTarget(document.createPrimitiveTarget().setAttribute('POSITION', document.createAccessor().setType('VEC3')
    .setArray(targetValues).setBuffer(buffer)));
  mesh.setWeights([0]);
  const times = document.createAccessor().setType('SCALAR').setArray(new Float32Array([0, 1, 2])).setBuffer(buffer);
  const translations = new Float32Array([0, 0, 0, 0, 1, 0, 0, 0, 0]);
  const values = document.createAccessor().setType('VEC3').setArray(translations).setBuffer(buffer);
  const sampler = document.createAnimationSampler().setInput(times).setOutput(values).setInterpolation('LINEAR');
  const channel = document.createAnimationChannel().setTargetNode(parent).setTargetPath('translation').setSampler(sampler);
  document.createAnimation('Motion').addSampler(sampler).addChannel(channel);
  const reader = await io();
  const result = await optimizeGlb(await reader.writeBinary(document), {detailPreserving: true});
  assert.equal(result.before.triangles, result.after.triangles);
  assert.equal(result.detail.protectedMeshes, 1);
  assert.equal(result.detail.quantizedStaticAttributes, false);
  const restored = await reader.readBinary(result.bytes);
  const restoredParent = restored.getRoot().listNodes().find(node => node.getName() === 'Animated Parent');
  const restoredPrimitive = restoredParent.listChildren()[0].getMesh().listPrimitives()[0];
  assert.deepEqual(restoredPrimitive.getAttribute('POSITION').getArray(), inputPositions);
  assert.deepEqual(orientedTriangles(restoredPrimitive.getIndices().getArray()), orientedTriangles(inputIndices));
  assert.deepEqual(restoredPrimitive.listTargets()[0].getAttribute('POSITION').getArray(), targetValues);
  const animation = restored.getRoot().listAnimations().find(item => item.getName() === 'Motion');
  assert.equal(animation.listChannels()[0].getTargetNode().getName(), 'Animated Parent');
  assert.deepEqual(animation.listSamplers()[0].getOutput().getArray(), translations);
});
