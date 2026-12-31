const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseGlb } = require('../lib/plantEnhancement');
const { derivePbr } = require('../lib/plantPbr');

function imageBytes(glb, slot) {
  const {json,remaining}=parseGlb(glb);
  const material=json.materials[0];
  const binding=slot==='normal' ? material.normalTexture : material.pbrMetallicRoughness[slot];
  const texture=json.textures[binding.index];
  const view=json.bufferViews[json.images[texture.source].bufferView];
  return remaining.subarray(8+(view.byteOffset||0),8+(view.byteOffset||0)+view.byteLength);
}

const fixture=process.env.MAPLE_PBR_FIXTURE_DIR;
const control=process.env.MAPLE_PBR_LIGHTING_CONTROL;
test('exact maple V4 retains the V3 albedo and normal and reproduces the native lighting control', {skip:!fixture||!control}, async()=>{
  const source=await fs.readFile(path.join(fixture,'original.glb'));
  const prior=await fs.readFile(path.join(fixture,'accepted.glb'));
  const result=await derivePbr(source,{materialIndex:0,profile:'mixed',maps:['albedo','normal','roughness']});
  assert.equal(result.evidence.profileEvidence.leaf.calibratedRoughnessChannelShift,43);
  assert.equal(result.evidence.profileEvidence.bark.roughnessBaseline,.86);
  assert.deepEqual(imageBytes(result.output,'baseColorTexture'),imageBytes(prior,'baseColorTexture'));
  assert.deepEqual(imageBytes(result.output,'normal'),imageBytes(prior,'normal'));
  const controlRoughness=execFileSync('/usr/bin/unzip',['-p',control,'textures/Inferred mixed roughness.png'],{maxBuffer:16*1024*1024});
  assert.deepEqual(imageBytes(result.output,'metallicRoughnessTexture'),controlRoughness);
  const before=parseGlb(source),after=parseGlb(result.output);
  assert.ok(after.remaining.subarray(8,before.remaining.length).equals(before.remaining.subarray(8)));
  for(const field of ['meshes','nodes','accessors','scenes']) assert.deepEqual(after.json[field],before.json[field]);
  if(process.env.MAPLE_PBR_LIGHTING_OUTPUT) await fs.writeFile(process.env.MAPLE_PBR_LIGHTING_OUTPUT,result.output,{flag:'wx'});
});
