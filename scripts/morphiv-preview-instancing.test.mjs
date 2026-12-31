import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Document, NodeIO } from '@gltf-transform/core';
import { inspectSource, materializeDocument } from '../lib/morphivModel.mjs';
import { createMorphivPreviewInstancing } from '../renderer/morphiv-preview-instancing.mjs';

async function repeatedPreview(extraOperations = []) {
  const sourceDoc = new Document();
  const buffer = sourceDoc.createBuffer();
  const position = sourceDoc.createAccessor().setType('VEC3').setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])).setBuffer(buffer);
  const material = sourceDoc.createMaterial('Stone');
  const primitive = sourceDoc.createPrimitive().setAttribute('POSITION', position).setMaterial(material);
  const mesh = sourceDoc.createMesh().addPrimitive(primitive);
  const sourceScene = sourceDoc.createScene().addChild(sourceDoc.createNode('Surface').setMesh(mesh));
  sourceDoc.getRoot().setDefaultScene(sourceScene);
  const bytes = await new NodeIO().writeBinary(sourceDoc);
  const sources = await Promise.all(['a', 'b', 'c'].map(id => inspectSource(bytes, { id, name: id, provenance: { origin: 'fixture' } })));
  const document = { schema: 'morphiv-semantic-v1', sources, operations: [
    { kind: 'set-transform', target: 'b:root', translation: [3, 0, 0] },
    { kind: 'set-transform', target: 'c:root', translation: [6, 0, 0] },
    { kind: 'group', id: 'group', name: 'Repeated stone', targets: ['a:root', 'b:root', 'c:root'] },
    ...extraOperations,
  ] };
  const preview = await materializeDocument(document, () => bytes);
  const result = await new GLTFLoader().parseAsync(preview.bytes.buffer.slice(preview.bytes.byteOffset, preview.bytes.byteOffset + preview.bytes.byteLength), '');
  const scene = new THREE.Scene(); scene.add(result.scene);
  const originalMeshes = []; result.scene.traverse(node => { if (node.isMesh) originalMeshes.push(node); });
  return { document, preview, result, scene, originalMeshes };
}

function drawInventory(scene) {
  const ordinary = [], instances = [];
  scene.traverseVisible(node => {
    if (node.isInstancedMesh) instances.push(node);
    else if (node.isMesh) ordinary.push(node);
  });
  return { ordinary, instances };
}

function capture(batch, scene) {
  let inventory;
  batch.render({ render(activeScene) { assert.equal(activeScene, scene); inventory = drawInventory(activeScene); } }, new THREE.PerspectiveCamera());
  return inventory;
}

test('three grouped same-source imports share a preview draw and retain original picking', async () => {
  const { document, result, scene, originalMeshes, preview } = await repeatedPreview();
  const batch = createMorphivPreviewInstancing(scene, result.scene, document, result.animations);
  const originalIDs = originalMeshes.map(mesh => mesh.userData.morphivComponentId);
  assert.equal(new Set(originalIDs).size, 3);
  const { ordinary, instances } = capture(batch, scene);
  assert.equal(ordinary.length, 0); assert.equal(instances.length, 1); assert.equal(instances[0].count, 3);
  assert.equal(instances[0].geometry, originalMeshes[0].geometry);
  assert.equal(instances[0].material, originalMeshes[0].material);
  const matrix = new THREE.Matrix4(); instances[0].getMatrixAt(1, matrix); assert.equal(matrix.elements[12], 3);
  assert.deepEqual(drawInventory(scene).ordinary, originalMeshes);
  assert.equal(drawInventory(scene).instances.length, 0);
  assert.deepEqual(originalMeshes.map(mesh => mesh.userData.morphivComponentId), originalIDs);
  assert.equal(preview.components.filter(component => component.mesh).length, 3);
  const ray = new THREE.Raycaster(new THREE.Vector3(3.2, .2, 2), new THREE.Vector3(0, 0, -1));
  assert.equal(ray.intersectObject(result.scene, true)[0].object, originalMeshes[1]);
  batch.dispose(); assert.equal(scene.children.length, 1);
});

test('live transforms, hidden ancestor, overlap and interrupted draw preserve originals', async () => {
  const { document, result, scene, originalMeshes } = await repeatedPreview();
  const batch = createMorphivPreviewInstancing(scene, result.scene, document, []);
  const root = originalMeshes[1].parent;
  root.position.x = 4;
  const draw = capture(batch, scene); const matrix = new THREE.Matrix4();
  draw.instances[0].getMatrixAt(1, matrix); assert.equal(matrix.elements[12], 4);
  root.visible = false; assert.equal(capture(batch, scene).ordinary.length, 2);
  root.visible = true; root.position.x = 0; assert.equal(capture(batch, scene).ordinary.length, 3);
  root.position.x = 4; root.scale.x = -1; assert.equal(capture(batch, scene).instances.length, 0);
  root.scale.x = 1;
  assert.throws(() => batch.render({ render() { throw new Error('Interrupted draw'); } }, null), /Interrupted draw/);
  assert.deepEqual(drawInventory(scene).ordinary, originalMeshes);
  batch.dispose();
});

test('material edits remain independent and animation disables batching', async () => {
  const { document, result, scene, originalMeshes } = await repeatedPreview([{ kind: 'material', target: 'b:m0', roughness: .4 }]);
  const batch = createMorphivPreviewInstancing(scene, result.scene, document, []);
  const draw = capture(batch, scene);
  assert.deepEqual(draw.ordinary, [originalMeshes[1]]); assert.equal(draw.instances[0].count, 2);
  batch.dispose();
  const animated = createMorphivPreviewInstancing(scene, result.scene, document, [new THREE.AnimationClip('Motion', 1, [])]);
  assert.equal(capture(animated, scene).instances.length, 0); animated.dispose();
});

test('transparent, sheared, unsupported and oversized repeated scenes fall back safely', async () => {
  const { document, result, scene, originalMeshes } = await repeatedPreview();
  for (const mesh of originalMeshes) mesh.material.transparent = true;
  const transparent = createMorphivPreviewInstancing(scene, result.scene, document, []);
  assert.equal(capture(transparent, scene).instances.length, 0);
  transparent.dispose();
  for (const mesh of originalMeshes) {
    mesh.material.transparent = false;
    mesh.material.alphaTest = 0.4;
  }
  const masked = createMorphivPreviewInstancing(scene, result.scene, document, []);
  assert.equal(capture(masked, scene).instances[0].count, 3);
  let unsupported;
  masked.render({ capabilities: { isWebGL2: false }, extensions: { has: () => false }, render() { unsupported = drawInventory(scene); } }, null);
  assert.equal(unsupported.instances.length, 0);
  assert.equal(unsupported.ordinary.length, 3);
  const mesh = originalMeshes[1];
  mesh.matrixAutoUpdate = false;
  mesh.matrix.elements[4] = 0.3;
  assert.equal(capture(masked, scene).instances.length, 0);
  masked.dispose();

  const shared = originalMeshes[0];
  // A large collection of shared primitive nodes can exceed the moved-frame
  // pairwise-overlap limit. Ordinary draws must remain available.
  for (let index = 0; index < 129; index++) {
    const duplicate = shared.clone();
    duplicate.position.x = 10 + 2 * index;
    result.scene.add(duplicate);
  }
  const oversized = createMorphivPreviewInstancing(scene, result.scene, document, []);
  const draw = capture(oversized, scene);
  assert.ok(draw.ordinary.length >= 129);
  assert.equal(draw.instances.some(instance => instance.count > 128), false);
  oversized.dispose();
});
