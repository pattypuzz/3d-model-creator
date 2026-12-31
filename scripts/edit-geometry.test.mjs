import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { compileEditGeometry } from '../lib/editGeometry.mjs';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3C0AAAAASUVORK5CYII=', 'base64');
const profile = { id: 'test', ratio: 0.12, error: 0.025, lockBorder: false };
const options = { maxControls: 6, profiles: [profile] };

function fixture() {
  const document = new Document();
  const buffer = document.createBuffer();
  const texture = document.createTexture('Source image').setImage(image).setMimeType('image/png');
  const material = document.createMaterial('Source PBR').setAlphaMode('MASK').setAlphaCutoff(0.42)
    .setDoubleSided(true).setRoughnessFactor(0.64).setMetallicFactor(0.15).setBaseColorTexture(texture)
    .setBaseColorFactor([0.8, 0.7, 0.6, 1]);
  const scene = document.createScene('Default');
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  return { document, buffer, material, scene, io };
}

// Use deliberately unwelded/indexed triangle soup, as found in real generation inputs. The
// two surfaces should form two edge-connected components despite split position vertices.
function sheets({ document, buffer, material }, name, offsets = [0, 3]) {
  const positions = [], normals = [], uvs = [];
  const segments = 16;
  function vertex(offset, x, y) {
    const u = x / segments, v = y / segments;
    positions.push(offset + u, v, 0.03 * Math.sin(u * Math.PI));
    const slope = 0.03 * Math.PI * Math.cos(u * Math.PI);
    const length = Math.hypot(slope, 1);
    normals.push(-slope / length, 0, 1 / length);
    uvs.push(u, v);
  }
  for (const offset of offsets) {
    for (let y = 0; y < segments; y++) {
      for (let x = 0; x < segments; x++) {
        for (const [i, j] of [[x, y], [x + 1, y], [x, y + 1], [x + 1, y], [x + 1, y + 1], [x, y + 1]]) vertex(offset, i, j);
      }
    }
  }
  const accessor = (type, array) => document.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const primitive = document.createPrimitive().setAttribute('POSITION', accessor('VEC3', Float32Array.from(positions)))
    .setAttribute('NORMAL', accessor('VEC3', Float32Array.from(normals)))
    .setAttribute('TEXCOORD_0', accessor('VEC2', Float32Array.from(uvs)))
    .setIndices(accessor('SCALAR', Uint16Array.from({ length: positions.length / 3 }, (_, i) => i)))
    .setMaterial(material);
  return { mesh: document.createMesh(name).addPrimitive(primitive), primitive };
}

function nodeByName(document, name) {
  const matches = document.getRoot().listNodes().filter(node => node.getName() === name);
  assert.equal(matches.length, 1, `Expected unique node ${name}`);
  return matches[0];
}

function primitiveFor(document, id) {
  const node = nodeByName(document, id);
  assert.equal(node.getExtras().editControlId, id);
  return node.getMesh().listPrimitives()[0];
}

function indexedTriangles(primitive) {
  const semantics = primitive.listSemantics().sort();
  const indices = primitive.getIndices().getArray();
  const triangles = [];
  for (let i = 0; i < indices.length; i += 3) {
    const triangle = [];
    for (let j = 0; j < 3; j++) {
      const vertex = indices[i + j];
      triangle.push(semantics.flatMap(semantic => {
        const attribute = primitive.getAttribute(semantic);
        const size = attribute.getElementSize();
        return Array.from(attribute.getArray().subarray(vertex * size, (vertex + 1) * size));
      }));
    }
    triangles.push(triangle);
  }
  return triangles;
}

function assertMaterial(primitive) {
  const material = primitive.getMaterial();
  assert.equal(material.getName(), 'Source PBR');
  assert.equal(material.getAlphaMode(), 'MASK');
  assert.equal(material.getAlphaCutoff(), 0.42);
  assert.equal(material.getDoubleSided(), true);
  assert.equal(material.getMetallicFactor(), 0.15);
  assert.equal(material.getRoughnessFactor(), 0.64);
  assert.deepEqual(material.getBaseColorFactor(), [0.8, 0.7, 0.6, 1]);
  assert.deepEqual(Buffer.from(material.getBaseColorTexture().getImage()), image);
}

const ordinalList = control => control.sourceTriangleRanges.flatMap(([start, count]) => Array.from({ length: count }, (_, i) => start + i));

test('matched controls preserve exact source triangles and occurrence identity, with reusable meshes and local fallback', async () => {
  const context = fixture();
  const { document, scene, io } = context;
  const { mesh, primitive } = sheets(context, 'Shared sheets');
  const parent = document.createNode('Parent').setTranslation([2, 3, 4]).setScale([2, 1, 1]);
  const first = document.createNode('Left').setMesh(mesh).setTranslation([1, 0, 0]);
  const second = document.createNode('Right').setMesh(mesh).setTranslation([-1, 0, 0]);
  parent.addChild(first).addChild(second);
  scene.addChild(parent);
  const sourceTriangles = indexedTriangles(primitive);
  const source = Buffer.from(await io.writeBinary(document));
  const result = await compileEditGeometry(source, options);
  assert.deepEqual(result.sourceBytes, source);
  assert.equal(result.receipt.sourceSHA256, createHash('sha256').update(source).digest('hex'));
  const controls = result.receipt.controls;
  assert.equal(controls.length, 4);
  assert.equal(new Set(controls.map(control => control.id)).size, 4);
  for (const occurrence of ['Left', 'Right']) {
    const local = controls.filter(control => control.sourceNodeName === occurrence);
    assert.equal(local.length, 2);
    assert.deepEqual(local.flatMap(ordinalList).sort((a, b) => a - b), sourceTriangles.map((_, i) => i));
    for (const control of local) assert.equal(control.componentIds.length, 1);
  }
  const reference = await io.readBinary(result.referenceBytes);
  const candidate = await io.readBinary(result.candidates[0].bytes);
  const sourceDocument = await io.readBinary(source);
  for (const control of controls) {
    const exact = primitiveFor(reference, control.id);
    assert.deepEqual(indexedTriangles(exact), ordinalList(control).map(index => sourceTriangles[index]));
    assert.deepEqual(nodeByName(reference, control.id).getWorldMatrix(), nodeByName(sourceDocument, control.sourceNodeName).getWorldMatrix());
    assert.deepEqual(nodeByName(candidate, control.id).getWorldMatrix(), nodeByName(reference, control.id).getWorldMatrix());
    assertMaterial(exact);
    assertMaterial(primitiveFor(candidate, control.id));
  }
  const left = controls.find(control => control.sourceNodeName === 'Left' && control.groupIndex === 0);
  const right = controls.find(control => control.sourceNodeName === 'Right' && control.groupIndex === 0);
  assert.equal(nodeByName(reference, left.id).getMesh(), nodeByName(reference, right.id).getMesh());
  const candidateReceipt = result.candidates[0].receipt.controls;
  assert.deepEqual(candidateReceipt.map(control => control.id), controls.map(control => control.id));
  assert.ok(candidateReceipt.every(control => control.candidateTriangles > 0));
  assert.ok(candidateReceipt.every(control => control.candidateTriangles < control.referenceTriangles));

  const fallback = await compileEditGeometry(source, { ...options, fallbackByProfile: { test: [left.id] } });
  assert.deepEqual(fallback.receipt.controls, controls);
  assert.equal(fallback.receipt.referenceSHA256, result.receipt.referenceSHA256);
  const mixed = await io.readBinary(fallback.candidates[0].bytes);
  assert.deepEqual(indexedTriangles(primitiveFor(mixed, left.id)), indexedTriangles(primitiveFor(reference, left.id)));
  assert.deepEqual(indexedTriangles(primitiveFor(mixed, right.id)), indexedTriangles(primitiveFor(candidate, right.id)));
  assert.notEqual(nodeByName(mixed, left.id).getMesh(), nodeByName(mixed, right.id).getMesh());
  assert.equal(fallback.candidates[0].receipt.controls.find(control => control.id === left.id).choice, 'original-fallback');
  assert.equal(fallback.candidates[0].receipt.controls.find(control => control.id === right.id).choice, 'simplified');
  await assert.rejects(compileEditGeometry(source, { ...options, fallbackByProfile: { test: ['unknown'] } }), /Unknown fallback control/);
});

test('a single connected component receives one control; animations and shared protected occurrences remain unchanged', async () => {
  const context = fixture();
  const { document, buffer, scene, io } = context;
  const { mesh: animatedMesh, primitive: animatedPrimitive } = sheets(context, 'Animated mesh', [0]);
  const delta = new Float32Array(animatedPrimitive.getAttribute('POSITION').getArray().length);
  delta[2] = 0.25;
  animatedPrimitive.addTarget(document.createPrimitiveTarget().setAttribute('POSITION', document.createAccessor()
    .setType('VEC3').setBuffer(buffer).setArray(delta)));
  animatedMesh.setWeights([0]);
  const parent = document.createNode('Animated parent');
  const animated = document.createNode('Animated child').setMesh(animatedMesh);
  const shared = document.createNode('Shared protected').setMesh(animatedMesh);
  parent.addChild(animated);
  scene.addChild(parent).addChild(shared);
  const translation = new Float32Array([0, 0, 0, 0, 2, 0]);
  const times = document.createAccessor().setType('SCALAR').setBuffer(buffer).setArray(new Float32Array([0, 1]));
  const values = document.createAccessor().setType('VEC3').setBuffer(buffer).setArray(translation);
  const sampler = document.createAnimationSampler().setInput(times).setOutput(values).setInterpolation('LINEAR');
  const channel = document.createAnimationChannel().setTargetNode(parent).setTargetPath('translation').setSampler(sampler);
  document.createAnimation('Move').addSampler(sampler).addChannel(channel);
  const { mesh: staticMesh } = sheets(context, 'Static mesh', [0]);
  scene.addChild(document.createNode('Connected static').setMesh(staticMesh));
  const source = Buffer.from(await io.writeBinary(document));
  const result = await compileEditGeometry(source, options);
  assert.deepEqual(result.receipt.controls.map(control => control.grouping), ['single-connected-component']);
  assert.deepEqual(result.receipt.protectedOccurrences.map(item => item.name).sort(), ['Animated child', 'Shared protected']);
  for (const bytes of [result.referenceBytes, result.candidates[0].bytes]) {
    const output = await io.readBinary(bytes);
    const parentNode = nodeByName(output, 'Animated parent');
    assert.equal(parentNode.listChildren()[0].getName(), 'Animated child');
    const actual = nodeByName(output, 'Animated child').getMesh();
    assert.equal(nodeByName(output, 'Shared protected').getMesh(), actual);
    assert.deepEqual(indexedTriangles(actual.listPrimitives()[0]), indexedTriangles(animatedPrimitive));
    assert.deepEqual(actual.listPrimitives()[0].listTargets()[0].getAttribute('POSITION').getArray(), delta);
    const animation = output.getRoot().listAnimations()[0];
    assert.equal(animation.listChannels()[0].getTargetNode(), parentNode);
    assert.deepEqual(animation.listSamplers()[0].getOutput().getArray(), translation);
  }
});

test('a wholly unsupported animated source remains byte-identical in every derivative', async () => {
  const context = fixture();
  const { document, scene, io, buffer } = context;
  const { mesh, primitive } = sheets(context, 'Morph mesh', [0]);
  primitive.addTarget(document.createPrimitiveTarget().setAttribute('POSITION', document.createAccessor()
    .setType('VEC3').setArray(new Float32Array(primitive.getAttribute('POSITION').getArray().length)).setBuffer(buffer)));
  mesh.setWeights([0]);
  scene.addChild(document.createNode('Morph').setMesh(mesh));
  const source = Buffer.from(await io.writeBinary(document));
  const result = await compileEditGeometry(source, options);
  assert.equal(result.receipt.controls.length, 0);
  assert.equal(result.receipt.protectedOccurrences.length, 1);
  assert.deepEqual(result.referenceBytes, source);
  assert.deepEqual(result.candidates[0].bytes, source);
});

test('total control budget spans multiple primitives and conservatively protects extra occurrences', async () => {
  const context = fixture();
  const { document, scene, io } = context;
  const { mesh } = sheets(context, 'First mesh', [0, 3, 6, 9]);
  const { primitive } = sheets(context, 'Extra primitive donor', [0, 3, 6, 9]);
  const donor = document.getRoot().listMeshes().find(item => item.getName() === 'Extra primitive donor');
  donor.removePrimitive(primitive);
  donor.dispose();
  mesh.addPrimitive(primitive);
  scene.addChild(document.createNode('First').setMesh(mesh));
  scene.addChild(document.createNode('Second').setMesh(mesh).setTranslation([0, 2, 0]));
  const source = Buffer.from(await io.writeBinary(document));
  const result = await compileEditGeometry(source, { ...options, maxControls: 3 });
  assert.equal(result.receipt.controls.length, 3);
  assert.ok(result.receipt.controls.every(control => control.sourceNodeName === 'First'));
  assert.deepEqual(new Set(result.receipt.controls.map(control => control.sourcePrimitiveIndex)), new Set([0, 1]));
  assert.equal(result.receipt.protectedOccurrences.length, 1);
  assert.deepEqual(result.receipt.protectedOccurrences[0].reasons, ['control budget']);
  const reference = await io.readBinary(result.referenceBytes);
  const candidate = await io.readBinary(result.candidates[0].bytes);
  assert.equal(nodeByName(reference, 'Second').getMesh().listPrimitives().length, 2);
  assert.equal(nodeByName(candidate, 'Second').getMesh().listPrimitives().length, 2);
  for (const [i, primitive] of mesh.listPrimitives().entries()) {
    assert.deepEqual(indexedTriangles(nodeByName(candidate, 'Second').getMesh().listPrimitives()[i]), indexedTriangles(primitive));
  }
});
