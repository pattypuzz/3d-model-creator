/** Local, reviewable growth estimates. The accepted catalog-source version stays immutable. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { generateGrowthStages, validateGrowth } = require('./plantGrowth');

const STAGES = ['atPlanting','year1','year3','year5','year10','year20','mature'];
const JOB_ID = /^growth-[0-9a-f-]{36}$/;
const hash = buffer => createHash('sha256').update(buffer).digest('hex');

class GrowthWorkspace {
  constructor(root, generate = generateGrowthStages) {
    this.root = path.resolve(root);
    this.generateStages = generate;
    this.pending = Promise.resolve();
  }

  enqueue(operation) {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  async load(jobId) {
    if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) throw new Error('Invalid growth set ID.');
    const base = await fs.realpath(this.root);
    const dir = await fs.realpath(path.join(base, jobId));
    if (path.dirname(dir) !== base) throw new Error('Invalid growth set directory.');
    const file = await fs.realpath(path.join(dir,'review.json'));
    if (path.dirname(file) !== dir) throw new Error('Invalid growth review path.');
    const job = JSON.parse(await fs.readFile(file,'utf8'));
    if (job.schema !== 1 || job.jobId !== jobId || !Array.isArray(job.stages)) throw new Error('Invalid growth review.');
    return {dir, job};
  }

  async save(dir, job) {
    const file = path.join(dir, 'review-' + randomUUID() + '.tmp');
    await fs.writeFile(file, JSON.stringify(job,null,2), {flag:'wx'});
    await fs.rename(file,path.join(dir,'review.json'));
  }

  async list() {
    await fs.mkdir(this.root,{recursive:true});
    const entries = await fs.readdir(this.root,{withFileTypes:true});
    const jobs = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !JOB_ID.test(entry.name)) continue;
      try { jobs.push((await this.load(entry.name)).job); } catch {}
    }
    return jobs.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }

  async generate(workspace, assetId, options = {}) {
    return this.enqueue(async () => {
      const {manifest} = await workspace.load(assetId);
      if (!manifest.catalogRecordId || manifest.kind !== 'model3d' || manifest.provenance?.license !== 'owned') throw new Error('Select an owned catalog GLB with growth estimates.');
      const growth=validateGrowth(manifest.growth);
      const {bytes, version} = await workspace.readVersion(assetId, manifest.acceptedVersionId);
      if (!version.fileName.endsWith('.glb')) throw new Error('Growth requires a GLB source.');
      await fs.mkdir(this.root,{recursive:true});
      const result = await this.generateStages(bytes,this.root,growth,{includeUsdz:true,includePreview:true,catalogRecordId:manifest.catalogRecordId,signal:options.signal});
      const jobId=path.basename(result.directory);
      if (!JOB_ID.test(jobId) || path.dirname(path.resolve(result.directory)) !== this.root) throw new Error('Invalid growth worker output.');
      const job = {schema:1,jobId,assetId,plantName:manifest.plantName || manifest.name,sourceVersionId:version.versionId,sourceSha256:version.sha256,catalogRecordId:manifest.catalogRecordId,catalogAssetId:manifest.catalogAssetId,growthSource:manifest.growthSource,catalogUpdateTime:manifest.provenance.catalogUpdateTime,createdAt:new Date().toISOString(),evidence:result.evidence,stages:result.stages.map(stage=>({key:stage.key,evidence:stage.evidence,decision:null}))};
      await this.save(result.directory,job);
      return job;
    });
  }

  async readArtifact(dir, stage, extension) {
    if (!STAGES.includes(stage.key) || !['glb','usdz','png'].includes(extension)) throw new Error('Invalid growth artifact.');
    const expected = {glb:stage.evidence.candidateSha256,usdz:stage.evidence.usdzSha256,png:stage.evidence.previewSha256}[extension];
    if (!expected) return null;
    const file = await fs.realpath(path.join(dir,stage.key+'.'+extension));
    if (path.dirname(file)!==dir) throw new Error('Invalid growth artifact path.');
    const bytes = await fs.readFile(file);
    if (hash(bytes)!==expected) throw new Error('Growth artifact integrity check failed.');
    return bytes;
  }

  async read(jobId, key) {
    const {dir,job}=await this.load(jobId);
    const stage=job.stages.find(item=>item.key===key);
    if (!stage) throw new Error('Growth stage unavailable.');
    return {bytes:await this.readArtifact(dir,stage,'glb'),evidence:stage.evidence};
  }

  async review(jobId,key,decision) {
    return this.enqueue(async()=>{
      if (!['approve','reject'].includes(decision)) throw new Error('Invalid growth review decision.');
      const {dir,job}=await this.load(jobId);
      const stage=job.stages.find(item=>item.key===key);
      if (!stage) throw new Error('Growth stage unavailable.');
      await this.readArtifact(dir,stage,'glb');
      stage.decision=decision;
      stage.reviewedAt=new Date().toISOString();
      await this.save(dir,job);
      return job;
    });
  }

  async export(jobId,key,destination) {
    return this.enqueue(async()=>{
      const {dir,job}=await this.load(jobId);
      const stage=job.stages.find(item=>item.key===key);
      if (!stage || stage.decision!=='approve') throw new Error('Approve the growth stage before exporting.');
      const artifacts = {};
      for(const ext of ['glb','usdz','png']){
        const bytes=await this.readArtifact(dir,stage,ext);
        if(bytes) artifacts[ext]=bytes;
      }
      if(!artifacts.glb)throw new Error('Verified growth GLB is unavailable.');
      const folder=path.join(await fs.realpath(destination),jobId+'-'+key+'-'+randomUUID().slice(0,8));
      await fs.mkdir(folder);
      const files=[];
      for(const [ext,bytes] of Object.entries(artifacts)){
        const name=key+'.'+ext;
        await fs.writeFile(path.join(folder,name),bytes,{flag:'wx'});
        files.push(name);
      }
      await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({jobId,assetId:job.assetId,catalogRecordId:job.catalogRecordId,catalogAssetId:job.catalogAssetId,sourceVersionId:job.sourceVersionId,sourceSha256:job.sourceSha256,growthSource:job.growthSource,catalogUpdateTime:job.catalogUpdateTime,stage},null,2),{flag:'wx'});
      files.push('receipt.json');
      return {directory:folder,files,arStatus:stage.evidence.arStatus,arError:stage.evidence.arError || null};
    });
  }
}

module.exports={GrowthWorkspace};
