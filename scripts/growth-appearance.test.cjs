const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash,randomUUID}=require('node:crypto');
const {GrowthWorkspace}=require('../lib/growthWorkspace');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const keys=['atPlanting','year1','year3','year5','year10','year20','mature'];
const url='https://example.org/real-photo';
const source=Buffer.from('synthetic source');
const candidate=Buffer.from('synthetic stage');
const image=Buffer.from([255,216,255,217]);
const preview=Buffer.from([137,80,78,71,13,10,26,10,1]);

test('appearance verdict is a separate, reference-bound review with no implied age or geometry approval',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'growth-appearance-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const destination=path.join(root,'export');await fs.mkdir(destination);
  const manifest={assetId:'iris',catalogRecordId:'iris',catalogAssetId:'iris:model:0',kind:'model3d',botanicalName:'Iris sibirica',cultivar:'Fixture Cultivar',acceptedVersionId:'v1',provenance:{license:'owned'},
    growthSource:'nursery-reference',formSource:'species-trajectory',
    growthReviewIssues:[{status:'needs-source',field:'growth.year1',reason:'Age-indexed site evidence missing.',sourceUrls:[url]}],
    growth:{...Object.fromEntries(keys.map(key=>[key,{heightFt:1,spreadFt:1,form:'upright-oval',canopyDensity:'dense'}])),aspectRatioShift:'narrow-to-wide'}};
  const workspace={load:async()=>({manifest}),readVersion:async()=>({bytes:source,version:{versionId:'v1',fileName:'source.glb',sha256:hash(source)}})};
  const generate=async (_bytes,parent,projection)=>{
    const directory=path.join(parent,'growth-'+randomUUID());await fs.mkdir(directory);
    await fs.writeFile(path.join(directory,'year1.glb'),candidate);
    await fs.writeFile(path.join(directory,'year1.png'),preview);
    return {directory,evidence:{growth:projection},stages:[{key:'year1',evidence:{target:projection.year1,sourceSha256:hash(source),candidateSha256:hash(candidate),previewSha256:hash(preview)}}]};
  };
  const service=new GrowthWorkspace(path.join(root,'growth'),generate);
  await fs.writeFile(path.join(root,'photo.jpg'),image);
  const reference={file:'photo.jpg',taxon:{grain:'species',scientificName:'Iris sibirica'},sourceUrl:url,attribution:'Fixture author',license:'public-domain',licenseEvidenceUrl:url,
    sha256:hash(image),observations:[{convention:'appearance-only',ageYears:null,label:'Species flowering context',appearance:'flowering',ageSourceUrl:url,context:'Age unknown.'}]};
  const photoManifest=path.join(root,'references.json');
  await fs.writeFile(photoManifest,JSON.stringify({schema:1,references:[reference]}));
  const imported=await service.importPhotos(workspace,'iris',photoManifest);
  assert.deepEqual(imported.assignments.year1,[]);
  const job=await service.generate(workspace,'iris',{photoManifest:{id:imported.id,manifestSha256:imported.manifestSha256}});
  assert.equal(job.formSource,'species-trajectory');
  assert.deepEqual(job.growthReviewIssues,manifest.growthReviewIssues);
  assert.equal(job.aspectRatioShift,'narrow-to-wide');
  assert.equal(job.evidence.growth.aspectRatioShift,'narrow-to-wide');
  await assert.rejects(service.review(job.jobId,'year1','approve',workspace),/appearance pass/);
  assert.equal((await service.read(job.jobId,'year1',workspace,true)).appearanceReviewStatus,'missing');
  await assert.rejects(service.reviewAppearance(job.jobId,'year1','0'.repeat(64),'pass','',workspace),/not in the current growth set/);
  const reviewed=await service.reviewAppearance(job.jobId,'year1',reference.sha256,'needs-work','Leaves too upright.',workspace);
  const appearance=reviewed.stages[0].appearanceReview;
  assert.equal(reviewed.stages[0].decision,null);
  assert.equal(appearance.binding.taxonScope,'species-context-only');
  assert.equal(appearance.binding.stageAgeMatch,false);
  assert.equal(appearance.binding.ageVerifiedByVerdict,false);
  assert.equal(appearance.binding.scope,'appearance-context-only');
  assert.equal(appearance.binding.candidateSha256,hash(candidate));
  assert.equal(appearance.binding.photoSha256,reference.sha256);
  assert.equal(appearance.binding.previewSha256,hash(preview));
  assert.equal((await service.read(job.jobId,'year1',workspace,true)).appearanceReviewStatus,'needs-work');
  await assert.rejects(service.export(job.jobId,'year1',destination,workspace),/Approve the growth stage/);
  await assert.rejects(service.review(job.jobId,'year1','approve',workspace),/appearance pass/);
  const passed=await service.reviewAppearance(job.jobId,'year1',reference.sha256,'pass','Corrected foliage.',workspace);
  assert.deepEqual(passed.stages[0].appearanceReviewHistory.map(entry=>entry.review.decision),['needs-work','pass']);
  assert.equal(passed.stages[0].decision,null);
  await service.review(job.jobId,'year1','approve',workspace);
  const exported=await service.export(job.jobId,'year1',destination,workspace);
  const receipt=JSON.parse(await fs.readFile(path.join(exported.directory,'receipt.json'),'utf8'));
  assert.equal(receipt.stage.appearanceReview.decision,'pass');
  assert.equal(receipt.growthSource,'nursery-reference');
  assert.equal(receipt.formSource,'species-trajectory');
  assert.deepEqual(receipt.growthReviewIssues,manifest.growthReviewIssues);
  assert.equal(receipt.aspectRatioShift,'narrow-to-wide');
  const {dir,job:stored}=await service.load(job.jobId);
  stored.stages[0].appearanceReview.notes='Modified without review.';
  await service.save(dir,stored);
  const stale=await service.read(job.jobId,'year1',workspace,true);
  assert.equal(stale.appearanceReviewStatus,'stale');
  assert.equal(stale.appearanceReview,null);
  assert.deepEqual(stale.preview,preview);
  await assert.rejects(service.export(job.jobId,'year1',destination,workspace),/Appearance review receipt integrity/);
  const corrected=await service.reviewAppearance(job.jobId,'year1',reference.sha256,'pass','Re-reviewed.',workspace);
  assert.deepEqual(corrected.stages[0].appearanceReviewHistory.map(entry=>entry.review.decision),['needs-work','pass','pass']);
  assert.equal(corrected.stages[0].decision,null);
  await assert.rejects(service.export(job.jobId,'year1',destination,workspace),/Approve the growth stage/);
  await service.review(job.jobId,'year1','approve',workspace);
  const previewPath=path.join(dir,'year1.png');
  await fs.writeFile(previewPath,Buffer.from('modified preview'));
  await assert.rejects(service.export(job.jobId,'year1',destination,workspace),/integrity/);
  await fs.writeFile(previewPath,preview);
  await service.reviewAppearance(job.jobId,'year1',reference.sha256,'needs-work','New issue.',workspace);
  await assert.rejects(service.approvedMaster(job.jobId,'year1',workspace),/Approve the growth-stage master/);
  manifest.acceptedVersionId='v2';
  await assert.rejects(service.reviewAppearance(job.jobId,'year1',reference.sha256,'pass','',workspace),/age source has changed/i);
});

test('catalog and imported manifest preserve independent form provenance and optional descriptor',async t=>{
  const {projectDocument,normalizeGrowthReviewIssues}=require('../lib/catalogHub');
  const {PlantWorkspace}=require('../lib/plantEnhancement');
  const {validateGrowth}=require('../lib/plantGrowth');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'growth-provenance-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const reviewIssue={status:'asset-identity',field:'growthEvidence',reason:'Exact cultivar model identity needs verification.',sourceUrls:[url],assetId:'maple:model:1'};
  const issueFields={status:{stringValue:reviewIssue.status},field:{stringValue:reviewIssue.field},reason:{stringValue:reviewIssue.reason},sourceUrls:{arrayValue:{values:[{stringValue:url}]}},assetId:{stringValue:reviewIssue.assetId}};
  const doc={name:'projects/iscape-ai-suite-dev/databases/(default)/documents/pilot_catalogPlants/maple',fields:{growthSource:{stringValue:'nursery-reference'},formSource:{stringValue:'species-trajectory'},growthEvidence:{mapValue:{fields:{reviewIssues:{arrayValue:{values:[{mapValue:{fields:issueFields}}]}}}}}}};
  const projected=projectDocument(doc);
  assert.equal(projected.growthSource,'nursery-reference');
  assert.equal(projected.formSource,'species-trajectory');
  assert.deepEqual(projected.growthReviewIssues,[reviewIssue]);
  const workspace=new PlantWorkspace(root);
  const imported=await workspace.importBytes({bytes:image,ext:'.jpg',name:'maple.jpg'},{...projected,catalogAssetId:'maple:model:1',growthReviewIssues:[...projected.growthReviewIssues,{...reviewIssue,assetId:'maple:model:2'}]});
  assert.equal((await workspace.load(imported.assetId)).manifest.formSource,'species-trajectory');
  assert.deepEqual((await workspace.load(imported.assetId)).manifest.growthReviewIssues,[reviewIssue]);
  delete doc.fields.formSource;
  assert.equal(projectDocument(doc).formSource,null);
  delete doc.fields.growthEvidence;
  assert.deepEqual(projectDocument(doc).growthReviewIssues,[]);
  assert.deepEqual(normalizeGrowthReviewIssues([{...reviewIssue,status:'verified'}, {...reviewIssue,sourceUrls:[url,'file:///local']}]),[reviewIssue]);
  const legacy=await workspace.importBytes({bytes:image,ext:'.jpg',name:'legacy.jpg'},projectDocument(doc));
  assert.equal(legacy.formSource,null);
  const growth=Object.fromEntries(keys.map(key=>[key,{heightFt:1,spreadFt:1,form:'rounded',canopyDensity:'dense'}]));
  assert.equal(validateGrowth({...growth,aspectRatioShift:'narrow-to-wide'}).aspectRatioShift,'narrow-to-wide');
  for(const invalid of [null,123,'   ',{}])assert.equal(validateGrowth({...growth,aspectRatioShift:invalid}).aspectRatioShift,undefined);
  assert.equal(validateGrowth(growth).aspectRatioShift,undefined);
});

test('a known visual hold prevents growth approval and export while permitting rejection',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'growth-held-appearance-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const destination=path.join(root,'export'); await fs.mkdir(destination);
  const growth=Object.fromEntries(keys.map(key=>[key,{heightFt:1,spreadFt:1,form:'rounded',canopyDensity:'dense'}]));
  const manifest={assetId:'fixture',catalogRecordId:'fixture',catalogAssetId:'fixture:model:0',kind:'model3d',botanicalName:'Iris sibirica',acceptedVersionId:'v1',provenance:{license:'owned'},growth};
  const workspace={load:async()=>({manifest}),readVersion:async()=>({bytes:source,version:{versionId:'v1',fileName:'source.glb',sha256:hash(source)}})};
  const generate=async (_bytes,parent,projection)=>{
    const directory=path.join(parent,'growth-'+randomUUID());await fs.mkdir(directory);
    await fs.writeFile(path.join(directory,'year1.glb'),candidate);
    return {directory,evidence:{growth:projection},stages:[{key:'year1',evidence:{target:projection.year1,sourceSha256:hash(source),candidateSha256:hash(candidate),componentMorphology:{visualHold:'Detached source components require correction.'}}}]};
  };
  const service=new GrowthWorkspace(path.join(root,'growth'),generate);
  const job=await service.generate(workspace,'fixture');
  await assert.rejects(service.review(job.jobId,'year1','approve',workspace),/held for visual review/);
  const stored=await service.load(job.jobId);
  Object.assign(stored.job.stages[0],{decision:'approve',reviewedAt:new Date().toISOString()});
  await service.save(stored.dir,stored.job);
  await assert.rejects(service.export(job.jobId,'year1',destination,workspace),/held for visual review/);
  await assert.rejects(service.approvedMaster(job.jobId,'year1',workspace),/held for visual review/);
  assert.equal((await service.review(job.jobId,'year1','reject',workspace)).stages[0].decision,'reject');
});

test('conflicted Abigail Rose record holds alternate growth assets and restored approvals',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'growth-cultivar-conflict-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const destination=path.join(root,'export');
  await fs.mkdir(destination);
  const growth=Object.fromEntries(keys.map(key=>[key,{heightFt:1,spreadFt:1,form:'rounded',canopyDensity:'dense'}]));
  const manifest={assetId:'alternate',catalogRecordId:'japanese-laceleaf-maple',catalogAssetId:'japanese-laceleaf-maple:model:7',
    kind:'model3d',botanicalName:'Acer palmatum dissectum',cultivar:'Abigail Rose',acceptedVersionId:'v1',
    provenance:{license:'owned'},growth};
  let fixtureSource=source;
  const workspace={load:async()=>({manifest}),readVersion:async()=>({bytes:fixtureSource,version:{versionId:'v1',fileName:'source.glb',sha256:hash(fixtureSource)}})};
  const generate=async (bytes,parent,projection)=>{
    const directory=path.join(parent,'growth-'+randomUUID());
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory,'year1.glb'),candidate);
    await fs.writeFile(path.join(directory,'year1.png'),preview);
    return {directory,evidence:{growth:projection},stages:[{key:'year1',evidence:{target:projection.year1,
      sourceSha256:hash(bytes),candidateSha256:hash(candidate),previewSha256:hash(preview),
      scientificAgeStatus:'unverified'}}]};
  };
  const service=new GrowthWorkspace(path.join(root,'growth'),generate);
  const job=await service.generate(workspace,'alternate');
  assert.match(job.stages[0].ownerVisualHold,/Abigail Rose/);
  assert.deepEqual((await service.read(job.jobId,'year1',workspace,true)).preview,preview);
  await assert.rejects(service.review(job.jobId,'year1','approve',workspace),/held for visual review:.*Abigail Rose/);
  const stored=await service.load(job.jobId);
  // An older approval without the visual hold must not regain export authority.
  delete stored.job.stages[0].ownerVisualHold;
  delete stored.job.identityReview;
  Object.assign(stored.job.stages[0],{decision:'approve',reviewedAt:new Date().toISOString()});
  await service.save(stored.dir,stored.job);
  await assert.rejects(service.export(job.jobId,'year1',destination,workspace),/held for visual review:.*Abigail Rose/);
  await assert.rejects(service.approvedMaster(job.jobId,'year1',workspace),/held for visual review:.*Abigail Rose/);
  assert.equal((await service.review(job.jobId,'year1','reject',workspace)).stages[0].decision,'reject');

  // Corrected naming alone cannot rehabilitate an audited incompatible asset.
  manifest.botanicalName='Acer palmatum';
  const renamed=await service.generate(workspace,'alternate');
  assert.equal(renamed.identityReview.status,'held');
  assert.match(renamed.stages[0].ownerVisualHold,/Abigail Rose/);
  // A newly supplied source can resume illustrative review; its identity and age
  // are still unverified.
  manifest.catalogAssetId='japanese-laceleaf-maple:new-model';
  manifest.assetId='new-source';
  fixtureSource=Buffer.from('distinct future source geometry');
  const reconciled=await service.generate(workspace,'new-source');
  assert.notEqual(reconciled.sourceSha256,job.sourceSha256);
  assert.equal(reconciled.identityReview.status,'unverified');
  assert.match(reconciled.stages[0].ownerVisualHold,/technical geometry check/);
  assert.equal(reconciled.stages[0].evidence.scientificAgeStatus,'unverified');
});

test('calibrated generic maple source and direct PBR lineage receive the same hold',()=>{
  const {MAPLE_SOURCE_SHA256}=require('../lib/mapleGrowthSource');
  const service=new GrowthWorkspace(os.tmpdir());
  for(const evidence of [{sourceSha256:MAPLE_SOURCE_SHA256},{
    sourceSha256:'1'.repeat(64),componentMorphology:{calibratedSourceSha256:MAPLE_SOURCE_SHA256}
  }]){
    const job={stages:[{evidence}]};
    service.applyOwnerVisualHolds(job);
    assert.match(job.stages[0].ownerVisualHold,/Abigail Rose/);
  }
});

test('Douglas iris seed stock scenario constrains only planting size and preserves the catalog projection', () => {
  const {seedGrownIrisProjection,validateGrowth,growthAgeEvidence}=require('../lib/plantGrowth');
  const stage={heightFt:2,spreadFt:3,form:'mounding',canopyDensity:'moderate'};
  const original=validateGrowth(Object.fromEntries(['atPlanting','year1','year3','year5','year10','year20','mature'].map(key=>[key,{...stage}])));
  const scenario=seedGrownIrisProjection(original);
  assert.equal(scenario.atPlanting.heightFt,.5);
  assert.equal(scenario.atPlanting.spreadFt,.75);
  assert.equal(original.atPlanting.heightFt,2);
  for(const key of ['year1','year3','year5','year10','year20','mature'])assert.deepEqual(scenario[key],original[key]);
  assert.equal(growthAgeEvidence(scenario,'atPlanting').scientificAgeStatus,'unverified');
  assert.deepEqual(validateGrowth(scenario),scenario);
});

test('seedling scenario requires the Douglas iris source and matched species record', () => {
  const {seedGrownIrisEligible}=require('../lib/plantGrowth');
  const hash='420da1ca8cf92571992507a4954952643ac852a152f1fa11a6403fe55fc80c71';
  const asset={catalogRecordId:'douglas-iris',botanicalName:'Iris douglasiana',cultivar:null};
  assert.equal(seedGrownIrisEligible(asset,hash),true);
  assert.equal(seedGrownIrisEligible({...asset,botanicalName:'Iris sibirica'},hash),false);
  assert.equal(seedGrownIrisEligible({...asset,cultivar:'Black Joker'},hash),false);
  assert.equal(seedGrownIrisEligible({...asset,catalogRecordId:'siberian-iris'},hash),false);
  assert.equal(seedGrownIrisEligible(asset,'f'.repeat(64)),false);
});

test('public cultivar references exclude a contradictory botanical name', async () => {
  const source=await require('node:fs/promises').readFile(require('node:path').join(__dirname,'../renderer/growth-cultivar-evidence.js'),'utf8');
  const {observationsForAsset}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const sample={catalogRecordId:'wild-hydrangea',botanicalName:'Hydrangea arborescens',cultivar:'Abetwo'};
  assert.ok(observationsForAsset(sample).length);
  assert.equal(observationsForAsset({...sample,botanicalName:'Hydrangea arborescens Annabelle'}).length,0);
  assert.equal(observationsForAsset({...sample,botanicalName:'Salvia'}).length,0);
  assert.ok(observationsForAsset({catalogRecordId:'japanese-laceleaf-maple',botanicalName:'Acer palmatum dissectum',cultivar:'Abigail Rose'}).length);
  assert.equal(observationsForAsset({catalogRecordId:'douglas-iris',botanicalName:'Iris douglasiana',cultivar:'other cultivar'}).length,0);
});

test('saved identical or normalized repeated growth geometry is held regardless of an old approval',()=>{
  const {GrowthWorkspace}=require('../lib/growthWorkspace');
  const service=new GrowthWorkspace('/private/tmp');
  const hash='a'.repeat(64), other='b'.repeat(64);
  const job={stages:[
    {key:'year3',decision:'approve',evidence:{candidateSha256:hash}},
    {key:'year5',decision:'approve',evidence:{candidateSha256:hash}},
    {key:'year10',decision:'approve',evidence:{candidateSha256:other,architectureComparison:{status:'verified-repeat',previousStage:'year5'}}},
    {key:'year20',evidence:{candidateSha256:'c'.repeat(64),architectureComparison:{status:'not-proven-repeat',scope:'all-earlier-stages-v1'}}},
  ]};
  service.applyOwnerVisualHolds(job);
  assert.deepEqual(job.stages[0].ownerRepeatedGeometry,['year5','year10']);
  assert.deepEqual(job.stages[1].ownerRepeatedGeometry,['year3','year10']);
  assert.deepEqual(job.stages[2].ownerRepeatedGeometry,['year3','year5']);
  for(const stage of job.stages.slice(0,3))assert.throws(()=>service.assertVisualAcceptanceAvailable(stage),/held for visual review/);
  assert.throws(()=>service.assertVisualAcceptanceAvailable(job.stages[3]),/technical geometry check/);
});

test('owner rejected Douglas iris chronology remains held on saved reviews',()=>{
  const {GrowthWorkspace}=require('../lib/growthWorkspace');
  const service=new GrowthWorkspace('/private/tmp');
  const job={sourceSha256:'420da1ca8cf92571992507a4954952643ac852a152f1fa11a6403fe55fc80c71',stages:[
    {key:'atPlanting',decision:'approve',evidence:{candidateSha256:'a'.repeat(64)}},
  ]};
  service.applyOwnerVisualHolds(job);
  assert.match(job.stages[0].ownerVisualHold,/Owner rejected the repeated Douglas iris/);
  assert.throws(()=>service.assertVisualAcceptanceAvailable(job.stages[0]),/held for visual review/);
});

test('historical unexamined sequences and separate unexamined age-source runs remain held',()=>{
  const {GrowthWorkspace}=require('../lib/growthWorkspace');
  const service=new GrowthWorkspace('/private/tmp');
  const job={stages:[{key:'year1',evidence:{candidateSha256:'1'.repeat(64)}},{key:'year3',evidence:{candidateSha256:'2'.repeat(64)}}]};
  service.applyOwnerVisualHolds(job);
  assert.ok(job.stages.every(stage=>/lacks normalized geometry comparison/.test(stage.ownerVisualHold)));
  job.stages.forEach(stage=>stage.evidence.architectureComparison={status:'not-proven-repeat'});
  service.applyOwnerVisualHolds(job);
  assert.ok(job.stages.every(stage=>/lacks normalized geometry comparison/.test(stage.ownerVisualHold)));
  job.stages.forEach(stage=>stage.evidence.architectureComparison.scope='all-earlier-stages-v1');
  job.sourceAnchors=[{},{}];
  service.applyOwnerVisualHolds(job);
  assert.ok(job.stages.every(stage=>/separately generated age sources/.test(stage.ownerVisualHold)));
});

test('positive matched age evidence is required even when shapes differ; generic fallback cannot bypass known species holds',()=>{
  const {GrowthWorkspace}=require('../lib/growthWorkspace');
  const service=new GrowthWorkspace('/private/tmp');
  const digest='a'.repeat(64),source='b'.repeat(64),preview='c'.repeat(64),photo='d'.repeat(64),manifest='e'.repeat(64);
  const stage={key:'year3',evidence:{candidateSha256:digest,previewSha256:preview,scientificAgeStatus:'unverified',architectureComparison:{status:'not-proven-repeat',scope:'all-earlier-stages-v1'}}};
  const job={sourceSha256:source,stages:[stage]};
  service.applyOwnerVisualHolds(job);
  assert.throws(()=>service.assertVisualAcceptanceAvailable(stage),/technical geometry check/);
  job.photoReferences={manifestSha256:manifest,references:[{sha256:photo,taxonScope:'exact-taxon',observations:[{appearance:'established'}]}],assignments:{year3:[{sha256:photo,match:'exact-landscape-age',observationIndex:0}]}};
  stage.appearanceReview={decision:'pass',binding:{taxonScope:'exact-taxon',photoManifestSha256:manifest,candidateSha256:digest,previewSha256:preview,sourceSha256:source,photoSha256:photo,stageAgeMatch:true}};
  service.applyOwnerVisualHolds(job);assert.doesNotThrow(()=>service.assertVisualAcceptanceAvailable(stage));
  stage.appearanceReview.binding.stageAgeMatch=false;service.applyOwnerVisualHolds(job);assert.throws(()=>service.assertVisualAcceptanceAvailable(stage),/technical geometry check/);
  job.sourceSha256='8755dfdec8986bb3bd6365c2ed637c05a43b87a9bc7972154c0e4202f0e0ff6c';service.applyOwnerVisualHolds(job);
  assert.match(stage.ownerVisualHold,/generic growth cannot clear/);
});

test('geometry metrics require byte binding, view aggregates and exact chronological predecessor',()=>{
  const {validVisualGeometryMetrics}=require('../lib/plantGrowth');
  const source='a'.repeat(64), first='b'.repeat(64), second='c'.repeat(64);
  const views=Object.fromEntries(['front','side','top'].map(name=>[name,{occupiedPixels:1024,coverage:.25,porosity:.5,projectedAreaM2:1}]));
  const metrics={version:'geometry-silhouette-v1',sourceSha256:source,candidateSha256:first,gridSize:64,
    limitation:'Geometry only.',normalized:{views,scaleM:2,meanCoverage:.25,meanPorosity:.5},comparison:null};
  assert.ok(validVisualGeometryMetrics(metrics,source,first));
  assert.equal(validVisualGeometryMetrics(metrics,source,second),false);
  const prior={key:'year1',candidateSha256:first,visualGeometryMetrics:metrics};
  const later={...metrics,candidateSha256:second,comparison:{previousStage:'year1',previousCandidateSha256:first,
    views:Object.fromEntries(Object.keys(views).map(name=>[name,{iou:1,coverageDelta:0,projectedAreaDeltaM2:0}])),
    minIoU:1,meanIoU:1,maxIoU:1}};
  assert.ok(validVisualGeometryMetrics(later,source,second,prior));
  assert.equal(validVisualGeometryMetrics({...later,comparison:{...later.comparison,meanIoU:.5}},source,second,prior),false);
  assert.equal(validVisualGeometryMetrics(later,source,second,{...prior,key:'year3'}),false);
  const service=new (require('../lib/growthWorkspace').GrowthWorkspace)('/private/tmp');
  const stage={key:'year1',evidence:{key:'year1',sourceSha256:source,candidateSha256:first,visualGeometryMetrics:metrics}};
  const job={schema:1,sourceSha256:source,stages:[stage],evidence:{stages:[stage.evidence]}};
  service.applyOwnerVisualHolds(job);
  assert.match(stage.ownerVisualHold,/technical geometry check/);
  stage.evidence={...stage.evidence,visualGeometryMetrics:{...metrics,candidateSha256:second}};
  service.applyOwnerVisualHolds(job);
  assert.match(stage.ownerVisualHold,/lacks verified visual geometry/);
});
