const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { parseGlb, PlantWorkspace } = require('../lib/plantEnhancement');
const { deriveMaterialSplit, inspectPbr } = require('../lib/plantPbr');

test('unverified input cannot enable material separation', () => {
  assert.throws(() => deriveMaterialSplit(Buffer.from('not the verified source')), /verified exact maple/);
});

for (const [name, fixture, expectedSha256] of [
  ['original', process.env.MAPLE_SPLIT_ORIGINAL, 'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664'],
  ['V4', process.env.MAPLE_SPLIT_V4, 'd44e031434915d8a41f90164546e40a0c9bf57649169d76df96b13a1d14b0c5d'],
  ['packaged V4', process.env.MAPLE_SPLIT_PACKAGED, '6372279e7d3f6648d3a77fc5ba5c4575ed04fb0a1a9d875236b04950cc336028']
]) {
  test(`${name}: exact complete model becomes a pending independently editable bark/leaf candidate`, {skip:!fixture}, async () => {
    const bytes = await fs.readFile(fixture);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'material-split-test-'));
    const workspace = new PlantWorkspace(dir);
    try {
      const imported = await workspace.importBytes({ bytes, ext: '.glb', name: 'Japanese laceleaf maple' });
      assert.equal(imported.versions[0].sha256, expectedSha256);
      assert.equal(inspectPbr(bytes).canSplitBarkLeaf, true);
      const split = await workspace.createPbrCandidate(imported.assetId, imported.originalVersionId, {operation:'split-bark-leaf'});
      const version = split.versions.at(-1);
      assert.equal(version.recipe, 'material-split');
      assert.equal(version.parentSha256, expectedSha256);
      assert.equal(version.evidence.sourceSha256, expectedSha256);
      assert.equal(version.evidence.candidateSha256, version.sha256);
      assert.equal(split.acceptedVersionId, imported.originalVersionId);
      assert.equal(split.decisions.length, 0);
      assert.deepEqual((await workspace.readVersion(imported.assetId, imported.originalVersionId)).bytes, bytes);
      const candidate = (await workspace.readVersion(imported.assetId, version.versionId)).bytes;
      const before = parseGlb(bytes), after = parseGlb(candidate);
      assert.deepEqual(after.remaining.subarray(8, before.remaining.length), before.remaining.subarray(8));
      const source = before.json, result = after.json;
      assert.deepEqual(result.accessors.slice(0, source.accessors.length), source.accessors);
      assert.deepEqual(result.bufferViews.slice(0, source.bufferViews.length), source.bufferViews);
      for (const key of ['images','textures','samplers','nodes','scenes','scene']) assert.deepEqual(result[key], source[key]);
      const originalPrimitive = source.meshes[0].primitives[0];
      const primitives = result.meshes[0].primitives;
      assert.equal(primitives.length, 2);
      assert.deepEqual(result.materials, ['Bark','Leaf'].map(name=>({...source.materials[0],name})));
      function data(parsed, accessorIndex) {
        const accessor = parsed.json.accessors[accessorIndex];
        const view = parsed.json.bufferViews[accessor.bufferView];
        const start = 8 + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
        return parsed.remaining.subarray(start, start + accessor.count * (accessor.type === 'VEC2' ? 8 : 2));
      }
      const uv = data(before, originalPrimitive.attributes.TEXCOORD_0);
      const indices = data(before, originalPrimitive.indices);
      const expected = [[],[]];
      for (let i = 0; i < indices.length; i += 6) {
        const face = [0,2,4].map(delta=>indices.readUInt16LE(i+delta));
        const u = face.map(index=>uv.readFloatLE(index*8));
        const role = u.every(value=>value>=0 && value<491/1024) ? 0 :
          u.every(value=>value>=493/1024 && value<=1) ? 1 : -1;
        assert.notEqual(role, -1);
        expected[role].push(...face);
      }
      assert.deepEqual(expected.map(values=>values.length/3), [10335,5568]);
      for (const [i, primitive] of primitives.entries()) {
        assert.deepEqual(primitive.attributes, originalPrimitive.attributes);
        assert.equal(primitive.material, i);
        const indexData = data(after, primitive.indices);
        const values = Array.from({length:indexData.length/2}, (_,i)=>indexData.readUInt16LE(i*2));
        assert.deepEqual(values, expected[i]); // Exact oriented triangle sequence in each role.
      }
      assert.equal(inspectPbr(candidate).canSplitBarkLeaf, false);
      await assert.rejects(workspace.createPbrCandidate(imported.assetId, version.versionId, {operation:'split-bark-leaf'}), /verified exact maple/);
      const drift = Buffer.from(bytes);
      drift[drift.length-1] ^= 1;
      assert.equal(inspectPbr(drift).canSplitBarkLeaf, false);
      assert.throws(()=>deriveMaterialSplit(drift), /verified exact maple/);
      const edited = await workspace.createMaterialCandidate(imported.assetId, version.versionId, {materialIndex:1, roughness:0.4});
      const editedBytes = (await workspace.readVersion(imported.assetId, edited.versions.at(-1).versionId)).bytes;
      const editedMaterials = parseGlb(editedBytes).json.materials;
      assert.deepEqual(editedMaterials[0], result.materials[0]);
      assert.equal(editedMaterials[1].pbrMetallicRoughness.roughnessFactor, 0.4);
      assert.deepEqual(parseGlb(editedBytes).remaining, after.remaining);
      assert.equal(edited.acceptedVersionId, imported.originalVersionId);
    } finally {
      await fs.rm(dir,{recursive:true,force:true});
    }
  });
}
