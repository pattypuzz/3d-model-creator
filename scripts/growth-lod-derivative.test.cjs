const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash,randomUUID}=require('node:crypto');
const {GrowthWorkspace}=require('../lib/growthWorkspace');
const {LOD_RECIPE,MAPLE_MASTER_SHA256}=require('../lib/growthLodDerivative');

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const keys=['atPlanting','year1','year3','year5','year10','year20','mature'];
const target={heightFt:1,spreadFt:1,form:'rounded',canopyDensity:'dense'};

test('moderate LOD is rejected before conversion for any unqualified stage or source',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'growth-lod-source-gate-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=Buffer.from('synthetic catalog source');
  const stageBytes=Buffer.from('synthetic mature master');
  assert.notEqual(hash(stageBytes),MAPLE_MASTER_SHA256);
  const manifest={assetId:'asset',catalogRecordId:'maple',catalogAssetId:'maple:model:0',kind:'model3d',
    provenance:{license:'owned'},acceptedVersionId:'v1',growth:Object.fromEntries(keys.map(key=>[key,target]))};
  const workspace={load:async()=>({manifest}),readVersion:async()=>({bytes:source,version:{versionId:'v1',fileName:'source.glb',sha256:hash(source)}})};
  const fakeMaster=async (_bytes,parent,projection)=>{
    const directory=path.join(parent,'growth-'+randomUUID());
    await fs.mkdir(directory);
    const stages=[];
    for(const key of ['year1','mature']) {
      await fs.writeFile(path.join(directory,key+'.glb'),stageBytes);
      stages.push({key,evidence:{target:projection[key],sourceSha256:hash(source),candidateSha256:hash(stageBytes)}});
    }
    return {directory,evidence:{growth:projection},stages};
  };
  let calls=0;
  const neverConvert=async()=>{calls++;throw new Error('Recipe gate failed');};
  const service=new GrowthWorkspace(path.join(root,'growth'),fakeMaster,neverConvert,neverConvert);
  const job=await service.generate(workspace,'asset');
  await service.review(job.jobId,'mature','approve',workspace);
  await service.review(job.jobId,'year1','approve',workspace);
  await assert.rejects(service.generateArDerivative(job.jobId,'mature',workspace,{recipe:'unknown'}),/Unsupported AR derivative recipe/);
  await assert.rejects(service.generateArDerivative(job.jobId,'mature',workspace,{recipe:LOD_RECIPE}),/exact tested mature maple master/);
  await assert.rejects(service.generateArDerivative(job.jobId,'year1',workspace,{recipe:LOD_RECIPE}),/exact tested mature maple master/);
  await assert.rejects(service.readArLodView(job.jobId,'mature','ar-invalid',45,workspace),/Invalid LOD review azimuth/);
  assert.equal(calls,0);
  const {dir}=await service.load(job.jobId);
  await assert.rejects(fs.stat(path.join(dir,'ar-derivatives')),{code:'ENOENT'});
});
