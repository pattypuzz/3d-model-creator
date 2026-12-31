import test from 'node:test';
import assert from 'node:assert/strict';
import { Document, NodeIO } from '@gltf-transform/core';
import { CARD_CLIP_SEMANTIC, compileCardGeometry } from '../lib/editCardGeometry.mjs';

const texture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3C0AAAAASUVORK5CYII=', 'base64');

async function makeFixture(cards, { morph = false, alpha = 'MASK' } = {}) {
  const document = new Document();
  const buffer = document.createBuffer();
  const mat = document.createMaterial('source').setAlphaMode(alpha).setAlphaCutoff(0.4).setDoubleSided(true)
    .setBaseColorTexture(document.createTexture().setImage(texture).setMimeType('image/png'));
  const position = [], normal = [], uv = [], color = [], indices = [];
  for (const [index, card] of cards.entries()) {
    const start = position.length / 3;
    const x = index * 5;
    position.push(x, 0, 0, x + 2, 0, 0, x, 1, 0, x + (card.bent ? 3 : 2), 1, 0);
    normal.push(0, 0, 1, 0, 0, 1, 0, 0, 1, ...(card.varyNormal ? [0.6, 0, 0.8] : [0, 0, 1]));
    uv.push(0, 0, 0.25, 0, 0, 0.25, ...(card.nonAffineUV ? [0.8, 0.25] : [0.25, 0.25]));
    color.push(0.25, 0.4, 0.5, 0.5, 0.4, 0.5, 0.25, 0.5, 0.5, 0.5, 0.5, 0.5);
    indices.push(start, start + 1, start + 2, start + 1, start + 3, start + 2);
  }
  const acc = (type, values, Type = Float32Array) => document.createAccessor().setBuffer(buffer).setType(type).setArray(Type.from(values));
  const primitive = document.createPrimitive().setMaterial(mat).setAttribute('POSITION', acc('VEC3', position))
    .setAttribute('NORMAL', acc('VEC3', normal)).setAttribute('TEXCOORD_0', acc('VEC2', uv))
    .setAttribute('COLOR_0', acc('VEC3', color)).setIndices(acc('SCALAR', indices, Uint16Array));
  const mesh = document.createMesh().addPrimitive(primitive);
  if (morph) {
    primitive.addTarget(document.createPrimitiveTarget().setAttribute('POSITION', acc('VEC3', new Float32Array(position.length))));
    mesh.setWeights([0]);
  }
  document.createScene().addChild(document.createNode('control_a').setMesh(mesh).setExtras({ editControlId: 'control_a' }));
  const io = new NodeIO();
  return { bytes: Buffer.from(await io.writeBinary(document)), io };
}

function element(primitive, semantic, index) {
  const attr = primitive.getAttribute(semantic);
  return Array.from(attr.getElement(index, []));
}

function lerpCard(vertices, x, y) {
  return vertices[0].map((value, i) => value + (vertices[1][i] - value) * x / 2 + (vertices[2][i] - value) * y / 2);
}

function close(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) <= 1e-7, `${value} differs from ${expected[i]}`));
}

test('one planar affine card becomes one oversized clipped triangle with unchanged interpolated attributes', async () => {
  const { bytes, io } = await makeFixture([{}]);
  const result = await compileCardGeometry(bytes);
  assert.equal(result.receipt.customRendererOnly, true);
  assert.equal(result.receipt.cards, 1);
  assert.equal(result.receipt.sourceTriangles, 2);
  assert.equal(result.receipt.candidateTriangles, 1);
  assert.deepEqual(result.receipt.controls, [{ id: 'control_a', sourceTriangles: 2, cards: 1, isolatedPairs: 1, candidateTriangles: 1 }]);
  const document = await io.readBinary(result.bytes);
  assert.equal(document.getRoot().getExtras().morphivCardGeometry.customRendererOnly, true);
  const primitive = document.getRoot().listNodes()[0].getMesh().listPrimitives()[0];
  const indices = Array.from(primitive.getIndices().getArray());
  assert.deepEqual(indices, [0, 1, 2]);
  assert.deepEqual(indices.map(index => element(primitive, CARD_CLIP_SEMANTIC, index)), [[0, 0], [2, 0], [0, 2]]);
  const vertices = semantic => indices.map(index => element(primitive, semantic, index));
  for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.25, 0.6], [0.8, 0.9]]) {
    close(lerpCard(vertices('POSITION'), x, y), [2 * x, y, 0]);
    close(lerpCard(vertices('TEXCOORD_0'), x, y), [0.25 * x, 0.25 * y]);
    close(lerpCard(vertices('NORMAL'), x, y), [0, 0, 1]);
    close(lerpCard(vertices('COLOR_0'), x, y), [0.25 + 0.25 * x, 0.4 + 0.1 * y, 0.5]);
  }
  const material = primitive.getMaterial();
  assert.deepEqual(Buffer.from(material.getBaseColorTexture().getImage()), texture);
  assert.equal(material.getAlphaMode(), 'MASK');
  assert.equal(material.getAlphaCutoff(), 0.4);
  assert.equal(document.getRoot().listNodes()[0].getName(), 'control_a');
});

test('non-affine geometry, UVs and varying normals retain both triangles and bypass clip', async () => {
  const { bytes, io } = await makeFixture([{}, { bent: true }, { varyNormal: true }, { nonAffineUV: true }]);
  const result = await compileCardGeometry(bytes);
  assert.equal(result.receipt.isolatedPairs, 4);
  assert.equal(result.receipt.cards, 1);
  assert.equal(result.receipt.candidateTriangles, 7);
  const document = await io.readBinary(result.bytes);
  const primitive = document.getRoot().listNodes()[0].getMesh().listPrimitives()[0];
  const indices = primitive.getIndices().getArray();
  for (const index of indices.subarray(3)) assert.deepEqual(element(primitive, CARD_CLIP_SEMANTIC, index), [0.5, 0.5]);
});

test('morphed or opaque source geometry remains byte-identical', async () => {
  for (const options of [{ morph: true }, { alpha: 'OPAQUE' }]) {
    const { bytes } = await makeFixture([{}], options);
    const result = await compileCardGeometry(bytes);
    assert.equal(result.receipt.cards, 0);
    assert.deepEqual(result.bytes, bytes);
  }
});
