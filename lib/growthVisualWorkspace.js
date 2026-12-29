/** Separate reviews for ground-free transparent cutouts and distance-only billboard derivatives. */
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash,randomUUID} = require('node:crypto');
const {generateVisualDerivative,VISUAL_RECIPE,VISUAL_ARTIFACTS,CUTOUTS,PREVIEWS} = require('./growthVisualDerivative');

const VISUAL_ID = /^visual-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BILLBOARD_ARTIFACTS = ['crossed-billboard.glb','crossed-billboard.usdz',...PREVIEWS];
const GROUPS = {cutouts:CUTOUTS,billboard:BILLBOARD_ARTIFACTS};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=value=>hash(Buffer.from(JSON.stringify(value)));
const SHA256=/^[a-f0-9]{64}$/;

function artifactNames(kind) {
  if(!Object.hasOwn(GROUPS,kind))throw new Error('Invalid visual derivative type.');
  return GROUPS[kind];
}

function groupBinding(record,kind) {
  return {masterSha256:record.masterSha256,evidenceSha256:record.evidenceSha256,
    artifacts:Object.fromEntries(artifactNames(kind).map(name=>[name,record.evidence.artifacts[name].sha256]))};
}

function validateEvidence(evidence,master) {
  if(!evidence||evidence.recipe!==VISUAL_RECIPE||evidence.sourceSha256!==hash(master.bytes)||
      JSON.stringify(evidence.target)!==JSON.stringify(master.target)||evidence.verified!==true||
      evidence.billboardTriangles!==4||evidence.native?.triangles!==4||
      evidence.arStatus!=='verified-structure-and-bounds'||evidence.automaticPromotion!==false||
      evidence.representation!=='distance-only-billboard')throw new Error('Visual derivative receipt did not verify the approved stage master.');
  const names=Object.keys(evidence.artifacts||{});
  if(names.length!==VISUAL_ARTIFACTS.length||VISUAL_ARTIFACTS.some(name=>{
    const receipt=evidence.artifacts[name];
    return !receipt||!SHA256.test(receipt.sha256)||!Number.isSafeInteger(receipt.bytes)||receipt.bytes<=0;
  }))throw new Error('Visual derivative artifact inventory is incomplete.');
}

class GrowthVisualWorkspace {
  constructor(growthWorkspace,render=generateVisualDerivative) {
    this.growth=growthWorkspace;
    this.render=render;
  }

  async directory(dir,create=false) {
    const folder=path.join(dir,'visual-derivatives');
    if(create)await fs.mkdir(folder,{recursive:true,mode:0o700});
    const real=await fs.realpath(folder);
    if(real!==folder||!(await fs.stat(real)).isDirectory())throw new Error('Invalid visual derivative directory.');
    return real;
  }

  async load(master,id) {
    if(typeof id!=='string'||!VISUAL_ID.test(id))throw new Error('Invalid visual derivative ID.');
    const base=await this.directory(master.dir);
    const dir=await fs.realpath(path.join(base,id));
    if(dir!==path.join(base,id))throw new Error('Invalid visual derivative path.');
    const reviewFile=await fs.realpath(path.join(dir,'review.json'));
    if(reviewFile!==path.join(dir,'review.json'))throw new Error('Invalid visual derivative review path.');
    const record=JSON.parse(await fs.readFile(reviewFile,'utf8'));
    if(record.schema!==1||record.derivativeId!==id||record.jobId!==master.job.jobId||record.key!==master.stage.key||
        record.recipe!==VISUAL_RECIPE||record.masterSha256!==hash(master.bytes)||record.masterSourceSha256!==master.sourceSha256||
        record.masterReviewedAt!==master.stage.reviewedAt||JSON.stringify(record.target)!==JSON.stringify(master.target)||
        record.evidenceSha256!==digest(record.evidence)||!record.decisions||!record.decisionBindings||!record.reviewedAt)throw new Error('Visual derivative master binding is stale or invalid.');
    validateEvidence(record.evidence,master);
    await this.verifyMasterCopy(dir,record.masterSha256);
    for(const kind of Object.keys(GROUPS)) {
      const decision=record.decisions[kind];
      if(![null,'approve','reject'].includes(decision))throw new Error('Invalid visual derivative review decision.');
      if(decision!==null&&(!record.reviewedAt[kind]||digest(record.decisionBindings[kind])!==digest(groupBinding(record,kind))))throw new Error('Visual derivative review binding is invalid.');
    }
    return {dir,record};
  }

  async verifyMasterCopy(dir,expected) {
    const file=await fs.realpath(path.join(dir,'master.glb'));
    if(file!==path.join(dir,'master.glb')||hash(await fs.readFile(file))!==expected)throw new Error('Visual derivative master copy failed integrity verification.');
  }

  async readArtifact(dir,record,name) {
    if(!VISUAL_ARTIFACTS.includes(name))throw new Error('Invalid visual derivative artifact name.');
    const file=await fs.realpath(path.join(dir,name));
    if(file!==path.join(dir,name))throw new Error('Invalid visual derivative artifact path.');
    const bytes=await fs.readFile(file);
    const expected=record.evidence.artifacts[name];
    if(!expected||hash(bytes)!==expected.sha256||bytes.length!==expected.bytes)throw new Error('Visual derivative artifact integrity check failed.');
    return bytes;
  }

  async generate(jobId,key,workspace,options={}) {
    return this.growth.enqueue(async()=>{
      const master=await this.growth.approvedMaster(jobId,key,workspace);
      const base=await this.directory(master.dir,true);
      const derivativeId='visual-'+randomUUID();
      const dir=path.join(base,derivativeId);
      await fs.mkdir(dir,{mode:0o700});
      const evidence=await this.render(master.bytes,dir,master.target,options);
      validateEvidence(evidence,master);
      const record={schema:1,derivativeId,jobId,key,recipe:VISUAL_RECIPE,masterSha256:hash(master.bytes),
        masterSourceSha256:master.sourceSha256,masterReviewedAt:master.stage.reviewedAt,target:master.target,
        createdAt:new Date().toISOString(),evidence,evidenceSha256:digest(evidence),
        decisions:{cutouts:null,billboard:null},decisionBindings:{cutouts:null,billboard:null},reviewedAt:{cutouts:null,billboard:null}};
      await this.verifyMasterCopy(dir,record.masterSha256);
      for(const name of VISUAL_ARTIFACTS)await this.readArtifact(dir,record,name);
      await fs.writeFile(path.join(dir,'review.json'),JSON.stringify(record,null,2),{flag:'wx'});
      return record;
    });
  }

  async list(jobId,key,workspace) {
    const master=await this.growth.approvedMaster(jobId,key,workspace);
    const base=await this.directory(master.dir).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!base)return [];
    const records=[];
    for(const entry of await fs.readdir(base,{withFileTypes:true})) {
      if(!entry.isDirectory()||!VISUAL_ID.test(entry.name))continue;
      try {records.push((await this.load(master,entry.name)).record);} catch {}
    }
    return records.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }

  async read(jobId,key,derivativeId,artifactName,workspace) {
    const master=await this.growth.approvedMaster(jobId,key,workspace);
    const {dir,record}=await this.load(master,derivativeId);
    return {bytes:await this.readArtifact(dir,record,artifactName),evidence:record.evidence,record};
  }

  async review(jobId,key,derivativeId,kind,decision,workspace) {
    return this.growth.enqueue(async()=>{
      const names=artifactNames(kind);
      if(!['approve','reject'].includes(decision))throw new Error('Invalid visual derivative review decision.');
      const master=await this.growth.approvedMaster(jobId,key,workspace);
      const {dir,record}=await this.load(master,derivativeId);
      for(const name of names)await this.readArtifact(dir,record,name);
      record.decisions[kind]=decision;
      record.decisionBindings[kind]=groupBinding(record,kind);
      record.reviewedAt[kind]=new Date().toISOString();
      await this.growth.save(dir,record);
      return record;
    });
  }

  async export(jobId,key,derivativeId,kind,destination,workspace) {
    return this.growth.enqueue(async()=>{
      const names=artifactNames(kind);
      const master=await this.growth.approvedMaster(jobId,key,workspace);
      const {dir,record}=await this.load(master,derivativeId);
      if(record.decisions[kind]!=='approve'||!record.reviewedAt[kind]||digest(record.decisionBindings[kind])!==digest(groupBinding(record,kind)))throw new Error('Approve this visual derivative type before exporting.');
      const artifacts={};
      for(const name of names)artifacts[name]=await this.readArtifact(dir,record,name);
      const folder=path.join(await fs.realpath(destination),jobId+'-'+key+'-'+derivativeId+'-'+kind+'-'+randomUUID().slice(0,8));
      await fs.mkdir(folder);
      for(const name of names)await fs.writeFile(path.join(folder,name),artifacts[name],{flag:'wx'});
      const source=master.stage.evidence.ageSource||master.job;
      const receipt={jobId,key,representation:kind,assetId:source.assetId,catalogAssetId:source.catalogAssetId,
        catalogRecordId:master.job.catalogRecordId,sourceVersionId:source.sourceVersionId,sourceSha256:master.sourceSha256,
        ageSource:master.stage.evidence.ageSource||null,masterApproval:master.stage.decisionBinding,
        masterSha256:record.masterSha256,target:record.target,visualRecipe:record.recipe,visualDerivativeId:record.derivativeId,
        decision:record.decisions[kind],reviewedAt:record.reviewedAt[kind],decisionBinding:record.decisionBindings[kind],
        evidenceSha256:record.evidenceSha256,artifacts:Object.fromEntries(names.map(name=>[name,record.evidence.artifacts[name]])),
        views:kind==='cutouts'?record.evidence.views:null,physicalSquareM:record.evidence.cutoutSquareM,
        usage:kind==='billboard'?record.evidence.usage:'Ground-free transparent orthographic cutouts'};
      await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
      return {directory:folder,files:[...names,'receipt.json'],kind};
    });
  }
}

module.exports={GrowthVisualWorkspace};
