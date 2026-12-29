const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash,randomUUID}=require('node:crypto');
const {GrowthWorkspace}=require('../lib/growthWorkspace');
const {GrowthVisualWorkspace}=require('../lib/growthVisualWorkspace');
const {VISUAL_RECIPE,VISUAL_ARTIFACTS,CUTOUTS}=require('../lib/growthVisualDerivative');

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const keys=['atPlanting','year1','year3','year5','year10','year20','mature'];
const target={heightFt:1,spreadFt:1,form:'rounded',canopyDensity:'dense'};
const source=Buffer.from('source fixture');
const masterBytes=Buffer.from('stage master fixture');

test('cutout and billboard approvals are independent and bound to an immutable accepted master',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'growth-visual-derivative-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const destination=path.join(root,'export');
  await fs.mkdir(destination);
  const manifest={assetId:'plant',catalogRecordId:'plant',catalogAssetId:'plant:model:0',kind:'model3d',
    provenance:{license:'owned'},acceptedVersionId:'v1',growth:Object.fromEntries(keys.map(key=>[key,target]))};
  const workspace={load:async()=>({manifest}),readVersion:async()=>({bytes:source,version:{versionId:'v1',fileName:'source.glb',sha256:hash(source)}})};
  const generateMaster=async (_bytes,parent,projection)=>{
    const dir=path.join(parent,'growth-'+randomUUID());
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir,'year1.glb'),masterBytes);
    return {directory:dir,evidence:{growth:projection},stages:[{key:'year1',evidence:{target:projection.year1,sourceSha256:hash(source),candidateSha256:hash(masterBytes)}}]};
  };
  let calls=0;
  const render=async (bytes,directory,stageTarget)=>{
    calls++;
    await fs.writeFile(path.join(directory,'master.glb'),bytes);
    const artifacts={};
    for(const name of VISUAL_ARTIFACTS) {
      const output=Buffer.from('synthetic '+name);
      await fs.writeFile(path.join(directory,name),output);
      artifacts[name]={sha256:hash(output),bytes:output.length};
    }
    return {verified:true,recipe:VISUAL_RECIPE,sourceSha256:hash(bytes),target:stageTarget,
      billboardTriangles:4,native:{triangles:4},arStatus:'verified-structure-and-bounds',automaticPromotion:false,
      representation:'distance-only-billboard',artifacts,views:{},cutoutSquareM:1,usage:'distance-only'};
  };
  const growth=new GrowthWorkspace(path.join(root,'growth'),generateMaster);
  const visual=new GrowthVisualWorkspace(growth,render);
  const job=await growth.generate(workspace,'plant');
  await assert.rejects(visual.generate(job.jobId,'year1',workspace),/Approve the growth-stage master/);
  assert.equal(calls,0);
  await growth.review(job.jobId,'year1','approve',workspace);
  const {dir}=await growth.load(job.jobId);
  const before=await fs.readFile(path.join(dir,'review.json'));
  const record=await visual.generate(job.jobId,'year1',workspace);
  assert.deepEqual(record.decisions,{cutouts:null,billboard:null});
  assert.equal(record.masterSha256,hash(masterBytes));
  assert.deepEqual(await visual.list(job.jobId,'year1',workspace),[record]);
  await assert.rejects(visual.read(job.jobId,'year1',record.derivativeId,'../master.glb',workspace),/artifact name/);
  const view=await visual.read(job.jobId,'year1',record.derivativeId,'view-000.png',workspace);
  assert.deepEqual(view.bytes,Buffer.from('synthetic view-000.png'));
  await assert.rejects(visual.export(job.jobId,'year1',record.derivativeId,'cutouts',destination,workspace),/Approve this visual derivative type/);
  await visual.review(job.jobId,'year1',record.derivativeId,'cutouts','approve',workspace);
  const rejected=await visual.review(job.jobId,'year1',record.derivativeId,'billboard','reject',workspace);
  assert.deepEqual(rejected.decisions,{cutouts:'approve',billboard:'reject'});
  await assert.rejects(visual.export(job.jobId,'year1',record.derivativeId,'billboard',destination,workspace),/Approve this visual derivative type/);
  const exported=await visual.export(job.jobId,'year1',record.derivativeId,'cutouts',destination,workspace);
  assert.deepEqual(exported.files,[...CUTOUTS,'receipt.json']);
  const receipt=JSON.parse(await fs.readFile(path.join(exported.directory,'receipt.json'),'utf8'));
  assert.equal(receipt.masterSha256,hash(masterBytes));
  assert.deepEqual(Object.keys(receipt.artifacts),CUTOUTS);
  assert.deepEqual(await fs.readFile(path.join(dir,'review.json')),before);
  assert.deepEqual(await fs.readFile(path.join(dir,'year1.glb')),masterBytes);
  const stored=path.join(dir,'visual-derivatives',record.derivativeId);
  const billboard=path.join(stored,'crossed-billboard.usdz');
  await fs.writeFile(billboard,Buffer.from('modified billboard'));
  await assert.rejects(visual.review(job.jobId,'year1',record.derivativeId,'billboard','approve',workspace),/integrity/);
  // A corrupted independent billboard does not invalidate approved cutouts.
  await visual.export(job.jobId,'year1',record.derivativeId,'cutouts',destination,workspace);
  await fs.writeFile(path.join(stored,'view-000.png'),Buffer.from('modified cutout'));
  await assert.rejects(visual.export(job.jobId,'year1',record.derivativeId,'cutouts',destination,workspace),/integrity/);
  manifest.acceptedVersionId='changed';
  await assert.rejects(visual.list(job.jobId,'year1',workspace),/age source has changed/i);
});
