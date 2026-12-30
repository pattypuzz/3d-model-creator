/** Pass output/receipt pairs from the exact-source season and flower canaries. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { parseGlb } = require('../lib/plantEnhancement');

const [seasonPath, seasonReceipt, flowerPath, flowerReceipt] = process.argv.slice(2);
assert.ok(flowerReceipt, 'Supply season.glb season.json flower.glb flower.json');
for (const [mode, glb, receipt, hash] of [
  ['season', seasonPath, seasonReceipt, 'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664'],
  ['flower', flowerPath, flowerReceipt, '2effb24490d6768234e9dd64a7a6f96d789dcaf4ab4148b6e202111d2fa4f06d'],
]) {
  const bytes = fs.readFileSync(glb);
  const evidence = JSON.parse(fs.readFileSync(receipt));
  const { json, remaining } = parseGlb(bytes);
  assert.equal(evidence.mode, mode);
  assert.equal(evidence.sourceSha256, hash);
  assert.equal(evidence.outputSha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(evidence.verified, true);
  if (mode === 'season') assert.equal(evidence.animatedComponents, 2784);
  else assert.ok(evidence.animatedComponents >= 4);
  const channels = json.animations.flatMap(animation => animation.channels);
  assert.ok(channels.length);
  assert.ok(channels.every(channel => channel.target.path === 'weights'));
  assert.ok(json.meshes.some(mesh => mesh.primitives.some(p => p.targets?.some(t => t.POSITION !== undefined))));
  for (const animation of json.animations) {
    for (const channel of animation.channels) {
      const sampler = animation.samplers[channel.sampler];
      const accessor = json.accessors[sampler.output];
      const view = json.bufferViews[accessor.bufferView];
      assert.equal(accessor.type, 'SCALAR');
      assert.equal(accessor.componentType, 5126);
      const start = 8 + (view.byteOffset || 0) + (accessor.byteOffset || 0);
      const weights = Array.from({ length: accessor.count }, (_, i) => remaining.readFloatLE(start + i * 4));
      assert.ok(Math.max(...weights) > Math.min(...weights), 'Morph weights must vary over time.');
    }
  }
  if (evidence.autumnColor) {
    const foliage = json.materials.find(material => material.name.startsWith('Illustrative autumn foliage'));
    assert.ok(foliage?.pbrMetallicRoughness.baseColorTexture);
    assert.ok(foliage.pbrMetallicRoughness.baseColorFactor[1] < 1);
    assert.equal(evidence.autumnColorAnimated, false);
  }
}
console.log('Both exact-source phenology canaries contain geometry morph-weight animation.');
