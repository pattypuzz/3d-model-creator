const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash,randomUUID} = require('node:crypto');
const {GrowthWorkspace} = require('../lib/growthWorkspace');
const {AR_RECIPE} = require('../lib/growthArDerivative');

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const stages=['atPlanting','year1','year3','year5','year10','year20','mature'];
const source=Buffer.from('synthetic source');
const master=Buffer.from('synthetic master');
const usd=Buffer.from('synthetic USDZ');
const preview=Buffer.from('synthetic preview');
const target={heightFt:1,spreadFt:1,form:'rounded',canopyDensity:'dense'};

test('AR derivative binds approved immutable master and requires independent approval',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'growth-ar-derivative-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const destination=path.join(root,'exports');
  await fs.mkdir(destination);
  const growth=Object.fromEntries(stages.map(key=>[key,target]));
  const manifest={assetId:'asset',catalogRecordId:'plant',catalogAssetId:'plant:model:0',kind:'model3d',
    provenance:{license:'owned'},acceptedVersionId:'version',growth};
  const workspace={load:async()=>({manifest}),readVersion:async()=>({bytes:source,version:{versionId:'version',fileName:'source.glb',sha256:hash(source)}})};
  let workerCalls=0;
  const fakeMaster=async (_bytes,parent,projection)=>{
    const directory=path.join(parent,'growth-'+randomUUID());
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory,'year1.glb'),master);
    return {directory,evidence:{growth:projection},stages:[{key:'year1',evidence:{target:projection.year1,sourceSha256:hash(source),candidateSha256:hash(master)}}]};
  };
  const fakeAr=async (bytes,directory,stageTarget)=>{
    workerCalls++;
    assert.deepEqual(bytes,master);
    await fs.writeFile(path.join(directory,'candidate.glb'),bytes);
    await fs.writeFile(path.join(directory,'candidate.usdz'),usd);
    await fs.writeFile(path.join(directory,'preview.png'),preview);
    return {recipe:AR_RECIPE,sourceSha256:hash(bytes),candidateSha256:hash(bytes),usdzSha256:hash(usd),previewSha256:hash(preview),
      target:stageTarget,verified:true,alphaTextureChannelsVerified:true,usdzPlacementVerified:true,triangleGeometryVerified:true,arStatus:'verified-structure-and-bounds'};
  };
  const service=new GrowthWorkspace(path.join(root,'growth'),fakeMaster,fakeAr);
  const job=await service.generate(workspace,'asset');
  await assert.rejects(service.generateArDerivative(job.jobId,'year1',workspace),/Approve the growth-stage master/);
  assert.equal(workerCalls,0);
  await service.review(job.jobId,'year1','approve',workspace);
  const {dir}=await service.load(job.jobId);
  const before=await fs.readFile(path.join(dir,'review.json'));
  const derivative=await service.generateArDerivative(job.jobId,'year1',workspace);
  assert.equal(derivative.decision,null);
  assert.equal(derivative.masterSha256,hash(master));
  assert.deepEqual(await service.listArDerivatives(job.jobId,'year1',workspace),[derivative]);
  const read=await service.readArDerivative(job.jobId,'year1',derivative.derivativeId,workspace);
  assert.deepEqual(read.bytes,master);
  assert.deepEqual(read.preview,preview);
  await assert.rejects(service.exportArDerivative(job.jobId,'year1',derivative.derivativeId,destination,workspace),/Approve this separate AR derivative/);
  const approved=await service.reviewArDerivative(job.jobId,'year1',derivative.derivativeId,'approve',workspace);
  assert.equal(approved.decisionBinding.usdzSha256,hash(usd));
  const exported=await service.exportArDerivative(job.jobId,'year1',derivative.derivativeId,destination,workspace);
  assert.deepEqual(exported.files,['year1.glb','year1.usdz','year1.png','receipt.json']);
  assert.deepEqual(await fs.readFile(path.join(exported.directory,'year1.usdz')),usd);
  assert.deepEqual(await fs.readFile(path.join(dir,'review.json')),before);
  assert.deepEqual(await fs.readFile(path.join(dir,'year1.glb')),master);
  const derivativePath=path.join(dir,'ar-derivatives',derivative.derivativeId,'candidate.usdz');
  await fs.writeFile(derivativePath,Buffer.from('altered candidate'));
  await assert.rejects(service.reviewArDerivative(job.jobId,'year1',derivative.derivativeId,'approve',workspace),/integrity/);
  await assert.rejects(service.exportArDerivative(job.jobId,'year1',derivative.derivativeId,destination,workspace),/integrity/);
  await fs.writeFile(derivativePath,usd);
  const second=await service.generateArDerivative(job.jobId,'year1',workspace);
  manifest.acceptedVersionId='changed-version';
  await assert.rejects(service.readArDerivative(job.jobId,'year1',second.derivativeId,workspace),/age source has changed/i);
  manifest.acceptedVersionId='version';
  await service.review(job.jobId,'year1','reject',workspace);
  await assert.rejects(service.reviewArDerivative(job.jobId,'year1',second.derivativeId,'approve',workspace),/Approve the growth-stage master/);
});
