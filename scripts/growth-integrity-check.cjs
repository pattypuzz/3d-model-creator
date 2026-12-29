/** Check genuine saved profile artifacts against final provenance and review guards. */
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {GrowthWorkspace}=require('../lib/growthWorkspace');
const {PlantWorkspace}=require('../lib/plantEnhancement');
const [profileRoot,destination]=process.argv.slice(2);
if(!profileRoot||!destination)throw new Error('Specify isolated existing UI test profile and new export scratch directory.');
(async()=>{
 const root=await fs.realpath(profileRoot);
 assert.ok(path.basename(root).startsWith('ui-workflow-'));
 const growth=new GrowthWorkspace(path.join(root,'userData','plant-growth'));
 const plants=new PlantWorkspace(path.join(root,'userData','plant-enhancement'));
 await fs.mkdir(destination,{recursive:true});
 const jobs=await growth.list();assert.ok(jobs.length>0);
 let checked=0;
 for(const item of jobs){
  const {job,dir}=await growth.load(item.jobId);
  for(const stage of job.stages){
   const e=stage.evidence;assert.ok(e.componentMorphology);
   assert.equal(e.componentMorphology.sourceSha256,e.sourceSha256);
   assert.equal(e.componentMorphology.candidateSha256,e.candidateSha256);
   assert.equal(e.componentMorphology.usdzSha256,e.usdzSha256);
   assert.equal(e.componentMorphology.previewSha256,e.previewSha256);
   for(const ext of ['glb','usdz','png'])assert.ok(await growth.readArtifact(dir,stage,ext));
   checked++;
  }
  const approved=job.stages.find(s=>s.decision==='approve');
  assert.ok(approved);
  await growth.review(job.jobId,approved.key,'approve',plants);
  const exported=await growth.export(job.jobId,approved.key,destination,plants);
  assert.ok(exported.files.includes(approved.key+'.usdz'));
  const stale={load:async id=>{const found=await plants.load(id);return {...found,manifest:{...found.manifest,acceptedVersionId:'simulated-stale-version'}};},readVersion:plants.readVersion.bind(plants)};
  await assert.rejects(growth.export(job.jobId,approved.key,destination,stale),/source has changed/);
 }
 console.log('GROWTH INTEGRITY PASS',JSON.stringify({jobs:jobs.length,stagesChecked:checked}));
})().catch(error=>{console.error(error);process.exitCode=1});
