const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash,randomUUID}=require('node:crypto');
const {GrowthWorkspace}=require('../lib/growthWorkspace');
const {documentedStageAppearance,documentedRepeatedAppearance}=require('../lib/growthPhotos');

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const source=Buffer.from('synthetic source');
const preview=Buffer.from([137,80,78,71,13,10,26,10,1]);
const sourceUrl='https://example.org/fixture';
const keys=['year3','year5'];
const target={heightFt:2/.3048,spreadFt:2/.3048,form:'fountain',canopyDensity:'dense'};

function documentation(year){
  return {specimenId:'Fixture accession 17',observedOn:`${2020+year}-05-15`,plantedOn:'2020-05-15',
    plantingSourceUrl:sourceUrl,plantingStock:'Division with three rooted fans',stockPropagation:'division',
    site:'Fixture trial garden',management:'Divided shoots at planting, no subsequent division',
    phenology:'vegetative',continuity:'same-colony-renewal',dimensions:{unit:'cm',
      height:{minimum:190,maximum:210},spread:{minimum:190,maximum:210},sourceUrl,basis:'measured',
      method:'Synthetic ruler height above soil and maximum crown width.'}};
}

function geometryMetrics(candidateHash,previous){
  const names=['front','side','top'];
  const views=Object.fromEntries(names.map(name=>[name,{occupiedPixels:1024,coverage:.25,porosity:.5,projectedAreaM2:1}]));
  return {version:'geometry-silhouette-v1',sourceSha256:hash(source),candidateSha256:candidateHash,gridSize:64,
    limitation:'Geometry only.',normalized:{views,scaleM:2,meanCoverage:.25,meanPorosity:.5},
    comparison:previous?{previousStage:previous.key,previousCandidateSha256:previous.candidateSha256,
      views:Object.fromEntries(names.map(name=>[name,{iou:1,coverageDelta:0,projectedAreaDeltaM2:0}])),minIoU:1,meanIoU:1,maxIoU:1}:null};
}

async function fixture(t,documentationForYear){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'growth-documentation-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const service=new GrowthWorkspace(path.join(root,'growth'));
  const manifest={assetId:'fixture',catalogRecordId:'fixture',catalogAssetId:'fixture:model:0',kind:'model3d',
    botanicalName:'Iris sibirica',acceptedVersionId:'v1',provenance:{license:'owned'}};
  const workspace={load:async()=>({manifest}),readVersion:async()=>({bytes:source,version:{sha256:hash(source),versionId:'v1'}})};
  const records=[];
  for(const year of [3,5]){
    const file=`photo-${year}.jpg`;
    const image=Buffer.from([255,216,255,217,year]);
    await fs.writeFile(path.join(root,file),image);
    const observation={convention:'years-after-landscape-planting',ageYears:year,label:`Year ${year}`,appearance:'established',
      ageSourceUrl:sourceUrl,context:'Synthetic test only.'};
    const detail=documentationForYear(year);
    if(detail!==undefined) observation.documentation=detail;
    records.push({file,taxon:{grain:'species',scientificName:manifest.botanicalName},sourceUrl,
      attribution:'Synthetic reference',license:'owned',licenseEvidenceUrl:sourceUrl,sha256:hash(image),observations:[observation]});
  }
  const photoManifest=path.join(root,'references.json');
  await fs.writeFile(photoManifest,JSON.stringify({schema:1,references:records}));
  const photos=await service.importPhotos(workspace,manifest.assetId,photoManifest);
  const jobId='growth-'+randomUUID();
  const dir=path.join(service.root,jobId);
  await fs.mkdir(dir);
  const stages=[];
  for(const key of keys){
    const candidate=Buffer.from('synthetic candidate '+key);
    const candidateSha256=hash(candidate);
    const previous=stages.at(-1);
    await fs.writeFile(path.join(dir,key+'.glb'),candidate);
    await fs.writeFile(path.join(dir,key+'.png'),preview);
    const evidence={key,target,actual:{heightM:2,spreadM:2},sourceSha256:hash(source),candidateSha256,previewSha256:hash(preview),
      scientificAgeStatus:'unverified',architectureComparison:{status:previous?'verified-repeat':'not-proven-repeat',scope:'all-earlier-stages-v1',
        ...(previous?{previousStage:previous.key,maxNormalizedCornerError:0,normalizedTolerance:5e-5}:{})},
      visualGeometryMetrics:geometryMetrics(candidateSha256,previous),componentMorphology:{sourceSha256:hash(source),candidateSha256,seasonProfile:'vegetative'}};
    stages.push(evidence);
  }
  const evidence={growth:Object.fromEntries(keys.map(key=>[key,target])),stages};
  await fs.writeFile(path.join(dir,'receipt.json'),JSON.stringify(evidence));
  const job={schema:1,jobId,assetId:manifest.assetId,catalogRecordId:manifest.catalogRecordId,catalogAssetId:manifest.catalogAssetId,
    sourceSha256:hash(source),sourceVersionId:'v1',createdAt:new Date().toISOString(),evidence,photoReferences:photos,
    stages:stages.map(stage=>({key:stage.key,evidence:{...stage,photoReferences:photos.assignments[stage.key]},decision:null}))};
  await service.save(dir,job);
  const review=key=>service.reviewAppearance(jobId,key,photos.assignments[key][0].sha256,'pass','Synthetic review.',workspace);
  return {root,service,workspace,job,photos,review,dir,jobId};
}

test('legacy age photo claims remain available for appearance review without clearing a repeated-stage hold',async t=>{
  const {service,workspace,photos,review,jobId}=await fixture(t,()=>undefined);
  assert.equal(photos.assignments.year3[0].match,'exact-landscape-age');
  assert.equal(photos.references[0].observations[0].documentation,undefined);
  await review('year3');
  await review('year5');
  await assert.rejects(service.review(jobId,'year3','approve',workspace),/same specimen or renewing colony/);
  const {job}=await service.load(jobId);
  assert.ok(job.stages.every(stage=>stage.appearanceReview.decision==='pass'));
  assert.ok(job.stages.every(stage=>stage.ownerVisualHold));
});

test('same documented, reviewed colony can support a repeated illustration while scientific age remains unverified',async t=>{
  const {service,workspace,photos,review,jobId,root,dir}=await fixture(t,documentation);
  assert.deepEqual(photos.references[0].observations[0].documentation,documentation(3));
  await review('year3');
  await assert.rejects(service.review(jobId,'year3','approve',workspace),/same specimen or renewing colony/);
  await review('year5');
  const approved=await service.review(jobId,'year3','approve',workspace);
  assert.equal(approved.stages[0].evidence.scientificAgeStatus,'unverified');
  assert.equal(approved.stages[0].appearanceReview.binding.ageVerifiedByVerdict,false);
  const exported=await service.export(jobId,'year3',root,workspace);
  assert.deepEqual(exported.files,['year3.glb','year3.png','receipt.json']);
  const restored=await service.load(jobId);
  restored.job.stages[1].evidence.architectureComparison={scope:'all-earlier-stages-v1',status:'not-proven-repeat'};
  await service.save(dir,restored.job);
  // A changed peer must not erase a repeat link and revive an older approval.
  await assert.rejects(service.export(jobId,'year3',root,workspace),/sequence differs from the original geometry receipt/);
});

test('same shape with different specimens or planting history stays held',async t=>{
  const {service,workspace,review,jobId}=await fixture(t,year=>({...documentation(year),specimenId:'Fixture accession '+year}));
  await review('year3');
  await review('year5');
  await assert.rejects(service.review(jobId,'year3','approve',workspace),/same specimen or renewing colony/);
});

test('one photograph or one observation date cannot establish a repeated plateau',()=>{
  const a={...documentation(3),photoSha256:'a'.repeat(64)};
  const b={...documentation(5),photoSha256:'b'.repeat(64)};
  assert.equal(documentedRepeatedAppearance([a,b]),true);
  assert.equal(documentedRepeatedAppearance([a,{...b,photoSha256:a.photoSha256}]),false);
  assert.equal(documentedRepeatedAppearance([a,{...b,observedOn:a.observedOn}]),false);
});

test('removing morphology or altering age status from review cannot unlock a stage',async t=>{
  const {service,jobId,dir}=await fixture(t,documentation);
  const {job}=await service.load(jobId);
  delete job.stages[0].evidence.componentMorphology;
  job.stages[1].evidence.scientificAgeStatus='verified';
  await service.save(dir,job);
  const reloaded=await service.load(jobId);
  assert.ok(reloaded.job.stages.every(stage=>stage.ownerVisualHold));
});

test('documented stage context is bounded by measured dimensions, dates, propagation, and phenology',async t=>{
  const {photos,job}=await fixture(t,documentation);
  const reference=photos.references[0];
  const assignment=photos.assignments.year3[0];
  const stage=job.stages[0].evidence;
  assert.ok(documentedStageAppearance(reference,assignment,'year3',stage));
  assert.equal(documentedStageAppearance(reference,assignment,'year3',{...stage,actual:{heightM:3,spreadM:2}}),null);
  assert.equal(documentedStageAppearance(reference,assignment,'year3',{...stage,componentMorphology:{growthScenario:'seed-grown-iris'}}),null);
  for(const detail of [
    {...documentation(3),continuity:'replacement'},
    {...documentation(3),observedOn:'2024-05-15'},
    {...documentation(3),stockPropagation:'unknown'},
    {...documentation(3),phenology:'flowering'},
    {...documentation(3),management:null},
    {...documentation(3),dimensions:null},
    {...documentation(3),dimensions:{...documentation(3).dimensions,basis:'estimated'}},
  ]){
    const changed={...reference,observations:[{...reference.observations[0],documentation:detail}]};
    assert.equal(documentedStageAppearance(changed,assignment,'year3',stage),null);
  }
});
