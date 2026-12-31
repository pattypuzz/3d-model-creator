const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { parseGlb } = require('../lib/plantEnhancement');
const { deriveMaterialSplit, deriveRoleMaterialSplit } = require('../lib/plantPbr');
const sha = data => createHash('sha256').update(data).digest('hex');

function image(parsed, slot) {
  const { json, remaining } = parsed;
  const texture = json.textures[slot.index];
  const view = json.bufferViews[json.images[texture.source].bufferView];
  const offset = 8 + (view.byteOffset || 0);
  return remaining.subarray(offset, offset + view.byteLength);
}

test('role optics refuse unverified sources', async () => {
  await assert.rejects(deriveRoleMaterialSplit(Buffer.from('unverified')), /verified exact maple/);
});

for (const [name, fixture, output] of [
  ['original', process.env.MAPLE_SPLIT_ORIGINAL, null],
  ['V4', process.env.MAPLE_SPLIT_V4, process.env.MAPLE_ROLE_OPTICS_OUTPUT],
  ['packaged V4', process.env.MAPLE_SPLIT_PACKAGED, null],
]) {
  test(`${name}: preserve whole-model triangle roles and base alpha with four independently encoded surface maps`, { skip: !fixture }, async () => {
    const bytes = await fs.readFile(fixture);
    const plain = parseGlb(deriveMaterialSplit(bytes).output);
    const refined = await deriveRoleMaterialSplit(bytes);
    const source = parseGlb(bytes), candidate = parseGlb(refined.output);
    assert.equal(refined.evidence.candidateSha256, sha(refined.output));
    assert.equal(refined.evidence.originalMapBindingsPreserved, false);
    assert.equal(refined.evidence.originalBaseColorBindingPreserved, true);
    assert.equal(refined.evidence.measuredPhysicalProperties, false);
    assert.deepEqual(candidate.remaining.subarray(8, plain.remaining.length), plain.remaining.subarray(8));
    for (const key of ['meshes','nodes','accessors','scenes']) assert.deepEqual(candidate.json[key], plain.json[key]);
    assert.deepEqual(candidate.json.bufferViews.slice(0, plain.json.bufferViews.length), plain.json.bufferViews);
    const sourceMaterial = source.json.materials[0];
    const base = image(source, sourceMaterial.pbrMetallicRoughness.baseColorTexture);
    const mapHashes = new Set();
    for (const material of candidate.json.materials) {
      const role = material.name.toLowerCase();
      const pbr = material.pbrMetallicRoughness;
      assert.deepEqual(image(candidate, pbr.baseColorTexture), base);
      for (const key of ['alphaMode','alphaCutoff','doubleSided']) assert.equal(material[key], sourceMaterial[key]);
      assert.equal(pbr.roughnessFactor, 1); assert.equal(pbr.metallicFactor, 0); assert.equal(material.normalTexture.scale, 1);
      for (const [name, slot] of [['normal', material.normalTexture], ['roughness', pbr.metallicRoughnessTexture]]) {
        const actual = sha(image(candidate, slot));
        assert.equal(actual, refined.evidence.roleMaps[role][name].sha256);
        mapHashes.add(actual);
      }
    }
    assert.equal(mapHashes.size, 4);
    const { bark, leaf } = refined.evidence.roleOptics;
    assert.ok(bark.afterEncoded.roughness.p50 > leaf.afterEncoded.roughness.p50 + .15);
    assert.ok(Math.abs(leaf.afterEncoded.roughness.p50 - .66) < .025);
    assert.ok(bark.afterEncoded.normalTiltDegrees.p95 < bark.beforeEncoded.normalTiltDegrees.p95);
    assert.ok(bark.afterEncoded.normalTiltDegrees.p50 > leaf.afterEncoded.normalTiltDegrees.p50);
    assert.ok(leaf.afterEncoded.normalTiltDegrees.p95 < leaf.beforeEncoded.normalTiltDegrees.p95);
    assert.ok(bark.metallicChannelZero && leaf.metallicChannelZero);
    if (output) await fs.writeFile(output, refined.output, { flag: 'wx' });
    console.log(JSON.stringify({ sha256: refined.evidence.candidateSha256, roleOptics: refined.evidence.roleOptics }));
  });
}
