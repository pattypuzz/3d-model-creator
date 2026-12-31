/**
 * Synthetic falsification witness for edit-response-aware representation.
 * Not a real-world novelty or measured renderer advantage claim.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const parts=['A','B','C','D'];
const make = ids => ids.map(id=>({id,alpha:1}));
const scenes={
  X:[make(['A','B']),make(['D','C'])],
  Y:[make(['A','C']),make(['D','B'])]
};
function coverage(scene, removed=[]) {
  const deleted=new Set(removed);
  return scene.reduce((total,ray)=>total+1-ray.reduce((transmittance,part)=>
    transmittance*(deleted.has(part.id)?1:1-part.alpha),1),0)/scene.length;
}
function visibleIds(scene) {
  return scene.map(ray=>ray.find(part=>part.alpha===1)?.id ?? null);
}
function marginalCoverage(scene) {
  return Object.fromEntries(parts.map(id=>[id,scene.filter(ray=>ray.some(part=>part.id===id)).length/scene.length]));
}
function restAndSingles(scene) {
  return {rest:coverage(scene),visibleIds:visibleIds(scene),marginalCoverage:marginalCoverage(scene),
    singleDeletionCoverage:Object.fromEntries(parts.map(id=>[id,coverage(scene,[id])]))};
}
const baselineX=restAndSingles(scenes.X), baselineY=restAndSingles(scenes.Y);
assert.deepEqual(baselineX,baselineY);
const deleted=['A','B'];
const jointX=coverage(scenes.X,deleted),jointY=coverage(scenes.Y,deleted);
assert.equal(jointX,0.5);assert.equal(jointY,1);
const minWorstCaseError=Math.abs(jointX-jointY)/2;
assert.equal(minWorstCaseError,.25);

// Encode only nonzero pair corrections to the independent one-edit response.
function corrections(scene) {
  const base=restAndSingles(scene);
  const pairs={};
  for(let i=0;i<parts.length;i++) for(let k=i+1;k<parts.length;k++){
    const a=parts[i],b=parts[k];
    const additive=base.singleDeletionCoverage[a]+base.singleDeletionCoverage[b]-base.rest;
    const residual=coverage(scene,[a,b])-additive;
    if(residual!==0)pairs[a+'+'+b]=residual;
  }
  return {...base,pairs};
}
const cx=corrections(scenes.X),cy=corrections(scenes.Y);
const prediction=(codec,a,b)=>codec.singleDeletionCoverage[a]+codec.singleDeletionCoverage[b]-codec.rest+(codec.pairs[a+'+'+b]||0);
for(const [scene,codec] of [[scenes.X,cx],[scenes.Y,cy]]) {
  for(let i=0;i<parts.length;i++)for(let k=i+1;k<parts.length;k++){
    assert.equal(prediction(codec,parts[i],parts[k]),coverage(scene,[parts[i],parts[k]]));
  }
}
// For fixed-view binary alpha footprints, encode the set of editable
// blockers along each subray. The subset-sum transform gives every possible
// joint deletion outcome without redrawing every subset.
function deletionExposure(rays,controlCount) {
  const length=1<<controlCount;
  const histogram=new Float64Array(length);
  for(const blockers of rays) histogram[blockers]+=1/rays.length;
  const exposed=Float64Array.from(histogram);
  for(let bit=0;bit<controlCount;bit++) {
    for(let mask=0;mask<length;mask++) {
      if(mask&(1<<bit)) exposed[mask]+=exposed[mask^(1<<bit)];
    }
  }
  return [...exposed];
}
const rayMasks=Array.from({length:256},(_,i)=>((i*73+19)^(i<<2))&255);
const exposure=deletionExposure(rayMasks,8);
const brute=Array.from({length:256},(_,deleted)=>rayMasks.filter(blockers=>(blockers&~deleted)===0).length/rayMasks.length);
assert.deepEqual(exposure,brute);
const candidate=rayMasks.map(mask=>mask&127); // deliberately dropped one editable blocker
const candidateExposure=deletionExposure(candidate,8);
const errors=exposure.map((value,i)=>Math.abs(value-candidateExposure[i]));
const worstError=Math.max(...errors);
assert.ok(worstError>0);
const subsetWitness={controls:8,subrays:rayMasks.length,deletionStates:256,exactExposures:exposure.length,
  offlineSubsetAdditions:8*128,bruteForceRaySubsetChecks:256*256,
  deliberatelyDroppedControlWorstExposureError:worstError,worstDeletionMask:errors.indexOf(worstError),
  scope:'Binary alpha, fixed pose/view and sampled footprint only. No general shading, deforming geometry, or real-time speed claim.'};
const report={scope:'synthetic two-ray opacity coverage witness; no measured 3D rendering, bandwidth or novelty claim',
  commonSummary:baselineX,deleteTogether:deleted,coverageX:jointX,coverageY:jointY,
  minWorstCaseErrorIfSummaryOnly:minWorstCaseError,pairCorrectionsX:cx.pairs,pairCorrectionsY:cy.pairs,
  jointDeletionChecks:12,exactPairResponses:true,subsetWitness,
  nextExperiment:'Use the actual positioned geometry, opacity and deformation, multiple views and light; compare sparse interaction-aware residual selection to ordinary appearance-based multi-LOD controls at matched byte and runtime budgets.'};
if(process.argv[2])fs.writeFileSync(process.argv[2],JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify(report,null,2));
