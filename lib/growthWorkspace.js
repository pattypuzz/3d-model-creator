/** Local, reviewable growth estimates. The accepted catalog-source version stays immutable. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { generateGrowthStages, validateGrowth } = require('./plantGrowth');
const {importPhotos,loadPhotos,readPhoto} = require('./growthPhotos');

const STAGES = ['atPlanting','year1','year3','year5','year10','year20','mature'];
const JOB_ID = /^growth-[0-9a-f-]{36}$/;
const EARLY_STAGES = STAGES.slice(0,3);
const LATE_STAGES = STAGES.slice(3);
const hash = buffer => createHash('sha256').update(buffer).digest('hex');

class GrowthWorkspace {
  constructor(root, generate = generateGrowthStages) {
    this.root = path.resolve(root);
    this.generateStages = generate;
    this.photoRoot = path.join(this.root,'photo-references');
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

  async importPhotos(workspace,assetId,manifestFile) {
    return this.enqueue(async () => {
      const {manifest} = await workspace.load(assetId);
      if (!manifest.catalogRecordId || manifest.kind !== 'model3d' || manifest.provenance?.license !== 'owned') throw new Error('Select an owned catalog GLB.');
      return importPhotos(this.photoRoot,manifestFile,manifest);
    });
  }

  async readPhoto(jobId,sha256) {
    const {job} = await this.load(jobId);
    if (!job.photoReferences) throw new Error('Growth set has no photo references.');
    return readPhoto(this.photoRoot,job.photoReferences.id,job.photoReferences.manifestSha256,sha256);
  }

  async verifyPhotoReferences(job) {
    if (!job.photoReferences) {
      if (job.stages.some(stage => stage.evidence.photoReferences || stage.decisionBinding?.photoManifestSha256)) throw new Error('Growth photo reference receipt is missing.');
      return;
    }
    const {receipt} = await loadPhotos(this.photoRoot,job.photoReferences.id,job.photoReferences.manifestSha256);
    if (receipt.catalogRecordId !== job.catalogRecordId || JSON.stringify(receipt) !== JSON.stringify(job.photoReferences)) throw new Error('Growth photo reference receipt differs from its imported manifest.');
    for (const stage of job.stages) {
      if (JSON.stringify(stage.evidence.photoReferences) !== JSON.stringify(receipt.assignments[stage.key])) throw new Error('Growth stage photo assignment differs from the reference receipt.');
    }
  }

  async generate(workspace, assetId, options = {}) {
    return this.enqueue(async () => {
      const {manifest} = await workspace.load(assetId);
      if (!manifest.catalogRecordId || manifest.kind !== 'model3d' || manifest.provenance?.license !== 'owned') throw new Error('Select an owned catalog GLB with growth estimates.');
      const growth=validateGrowth(manifest.growth);
      if (options.photoManifest && (typeof options.photoManifest !== 'object' || !/^[a-f0-9]{64}$/.test(options.photoManifest.manifestSha256 || ''))) throw new Error('Photo reference import hash is required.');
      const photos=options.photoManifest ? (await loadPhotos(this.photoRoot,options.photoManifest.id,options.photoManifest.manifestSha256,manifest)).receipt : null;
      if(options.seedGrownIris && (!options.componentProfile || options.youngAssetId)) throw new Error('Seed-grown iris requires the exact component profile.');
      const {bytes, version} = await workspace.readVersion(assetId, manifest.acceptedVersionId);
      if (!version.fileName.endsWith('.glb')) throw new Error('Growth requires a GLB source.');
      if(options.componentProfile&&options.youngAssetId)throw new Error('Choose component growth or separate age sources for a single comparison.');
      let young = null;
      if (options.youngAssetId) {
        const {manifest: anchor} = await workspace.load(options.youngAssetId);
        if (anchor.assetId===manifest.assetId || anchor.catalogAssetId===manifest.catalogAssetId || anchor.kind!=='model3d' ||
            anchor.provenance?.license!=='owned' || anchor.catalogRecordId!==manifest.catalogRecordId ||
            anchor.botanicalName!==manifest.botanicalName || anchor.cultivar!==manifest.cultivar) {
          throw new Error('Choose a distinct owned young source from the same catalog record and botanical identity.');
        }
        const source=await workspace.readVersion(anchor.assetId,anchor.acceptedVersionId);
        if (!source.version.fileName.endsWith('.glb') || hash(source.bytes)===hash(bytes)) throw new Error('The young source must be a distinct GLB, not a duplicate model.');
        young={manifest:anchor,...source};
      }
      await fs.mkdir(this.root,{recursive:true});
      const generatedOptions={includeUsdz:true,includePreview:true,catalogRecordId:manifest.catalogRecordId,signal:options.signal,componentProfile:options.componentProfile===true,seedGrownIris:options.seedGrownIris===true};
      const result = young
        ? await this.generateAnchoredSet({manifest,bytes,version},young,growth,generatedOptions)
        : await this.generateStages(bytes,this.root,growth,generatedOptions);
      const jobId=path.basename(result.directory);
      if (!JOB_ID.test(jobId) || path.dirname(await fs.realpath(result.directory)) !== await fs.realpath(this.root)) throw new Error('Invalid growth worker output.');
      const job = {schema:1,jobId,assetId,plantName:manifest.plantName || manifest.name,sourceVersionId:version.versionId,sourceSha256:version.sha256,catalogRecordId:manifest.catalogRecordId,catalogAssetId:manifest.catalogAssetId,growthSource:manifest.growthSource,catalogUpdateTime:manifest.provenance.catalogUpdateTime,createdAt:new Date().toISOString(),evidence:result.evidence,sourceAnchors:result.evidence.sourceAnchors?.map(({receipt,...anchor})=>anchor)||null,photoReferences:photos,stages:result.stages.map(stage=>({key:stage.key,evidence:{...stage.evidence,...(photos?{photoReferences:photos.assignments[stage.key]}:{})},decision:null}))};
      await this.save(result.directory,job);
      return job;
    });
  }

  async generateAnchoredSet(mature, young, growth, options) {
    const directory=path.join(await fs.realpath(this.root),'growth-'+randomUUID());
    await fs.mkdir(directory,{mode:0o700});
    const stageResults=[];
    const sourceReceipts=[];
    // Each input is processed once. Independent source meshes remain editable;
    // the transition is discrete, not a morph between unrelated topologies.
    for (const [source, keys, role] of [[young,EARLY_STAGES,'young'],[mature,LATE_STAGES,'mature']]) {
      options.signal?.throwIfAborted();
      const set=await this.generateStages(source.bytes,directory,growth,{...options,stages:keys});
      const real=await fs.realpath(set.directory);
      if (path.dirname(real)!==directory) throw new Error('Invalid age source output path.');
      const sourceIdentity={role,roleBasis:'operator-assigned source model; actual age unverified',assetId:source.manifest.assetId,catalogAssetId:source.manifest.catalogAssetId,
        sourceVersionId:source.version.versionId,sourceSha256:source.version.sha256,sourceName:source.manifest.name};
      sourceReceipts.push({...sourceIdentity,stages:keys,receipt:set.evidence});
      if(set.stages.length!==keys.length || new Set(set.stages.map(stage=>stage.key)).size!==keys.length) throw new Error('Unexpected age source stage count.');
      for(const stage of set.stages) {
        if(!keys.includes(stage.key)||stage.evidence.sourceSha256!==hash(source.bytes)||stage.evidence.sourceSha256!==source.version.sha256||!stage.evidence.candidateSha256) throw new Error('Unexpected age source stage or hash.');
        const transformation=stage.evidence.transformation || {};
        const scales=[transformation.heightScale,transformation.spreadScale].filter(Number.isFinite);
        const scaleReview=scales.some(scale=>scale<2/3||scale>1.5)
          ? 'Large change from source dimensions; inspect organ size and age before using the estimate.'
          : 'Age-specific morphology and dimensions still require review.';
        const evidence={...stage.evidence,ageSource:sourceIdentity,scaleReview};
        const record={key:stage.key,evidence};
        for(const ext of ['glb','usdz','png']) {
          const bytes=await this.readArtifact(real,record,ext);
          if(bytes)await fs.writeFile(path.join(directory,stage.key+'.'+ext),bytes,{flag:'wx'});
        }
        stageResults.push(record);
      }
    }
    const evidence={schema:1,createdAt:new Date().toISOString(),catalogRecordId:mature.manifest.catalogRecordId,
      growth,stageLabel:'Model-based visual estimate with selected young and mature source meshes; exact ages unverified.',
      sourceAnchors:sourceReceipts,stages:stageResults.map(stage=>stage.evidence)};
    const receiptPath=path.join(directory,'receipt.json');
    await fs.writeFile(receiptPath,JSON.stringify(evidence,null,2),{flag:'wx'});
    return {directory,stages:stageResults,receiptPath,evidence};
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

  async read(jobId, key, workspace) {
    const {dir,job}=await this.load(jobId);
    const stage=job.stages.find(item=>item.key===key);
    if (!stage) throw new Error('Growth stage unavailable.');
    if(workspace && job.photoReferences)await this.verifyAnchorSources(job,workspace);
    return {bytes:await this.readArtifact(dir,stage,'glb'),evidence:stage.evidence};
  }

  async verifyAnchorSources(job,workspace) {
    const anchors=job.sourceAnchors?.length ? job.sourceAnchors : (job.photoReferences||job.stages.some(stage=>stage.evidence.componentMorphology)) ? [{assetId:job.assetId,sourceVersionId:job.sourceVersionId,sourceSha256:job.sourceSha256}] : [];
    if(!anchors.length)return;
    if(!workspace)throw new Error('Age source verification requires the plant workspace.');
    if (new Set(job.stages.map(stage=>stage.key)).size !== job.stages.length ||
        job.stages.some(stage=>!STAGES.includes(stage.key))) throw new Error('Invalid growth stage map.');
    for(const anchor of anchors){
      const {manifest}=await workspace.load(anchor.assetId);
      if(manifest.acceptedVersionId!==anchor.sourceVersionId)throw new Error('An age source has changed. Generate a new growth set before approval or export.');
      const {bytes,version}=await workspace.readVersion(anchor.assetId,anchor.sourceVersionId);
      if(version.sha256!==anchor.sourceSha256||hash(bytes)!==anchor.sourceSha256)throw new Error('Age source integrity check failed.');
    }
    for(const stage of job.stages) {
      const assigned = job.sourceAnchors?.length
        ? anchors.find(anchor=>anchor.stages?.includes(stage.key))
        : anchors[0];
      const evidence = stage.evidence;
      if (!assigned || evidence.sourceSha256!==assigned.sourceSha256 ||
          (job.sourceAnchors?.length && (evidence.ageSource?.sourceSha256!==assigned.sourceSha256 ||
          evidence.ageSource?.assetId!==assigned.assetId || evidence.ageSource?.sourceVersionId!==assigned.sourceVersionId))) throw new Error('Growth stage source binding failed.');
      const component = evidence.componentMorphology;
      if (component && (component.sourceSha256!==evidence.sourceSha256 || component.candidateSha256!==evidence.candidateSha256)) throw new Error('Growth component source or candidate binding failed.');
    }
  }

  async review(jobId,key,decision,workspace) {
    return this.enqueue(async()=>{
      if (!['approve','reject'].includes(decision)) throw new Error('Invalid growth review decision.');
      const {dir,job}=await this.load(jobId);
      const stage=job.stages.find(item=>item.key===key);
      if (!stage) throw new Error('Growth stage unavailable.');
      await this.readArtifact(dir,stage,'glb');
      if(decision==='approve'){await this.verifyAnchorSources(job,workspace);await this.verifyPhotoReferences(job);}
      stage.decision=decision;
      stage.decisionBinding={candidateSha256:stage.evidence.candidateSha256,sourceSha256:stage.evidence.ageSource?.sourceSha256||job.sourceSha256,...(job.photoReferences?{photoManifestSha256:job.photoReferences.manifestSha256}:{})};
      stage.reviewedAt=new Date().toISOString();
      await this.save(dir,job);
      return job;
    });
  }

  async export(jobId,key,destination,workspace) {
    return this.enqueue(async()=>{
      const {dir,job}=await this.load(jobId);
      const stage=job.stages.find(item=>item.key===key);
      if (!stage || stage.decision!=='approve') throw new Error('Approve the growth stage before exporting.');
      await this.verifyAnchorSources(job,workspace);
      await this.verifyPhotoReferences(job);
      if(job.photoReferences && stage.decisionBinding?.photoManifestSha256!==job.photoReferences.manifestSha256) throw new Error('Review the current photo reference set before export.');
      if((job.sourceAnchors?.length||stage.evidence.componentMorphology||job.photoReferences)&&(stage.decisionBinding?.candidateSha256!==stage.evidence.candidateSha256||
          stage.decisionBinding?.sourceSha256!==(stage.evidence.ageSource?.sourceSha256||job.sourceSha256)))throw new Error('This approval does not bind the current age source and artifact. Review it again.');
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
      await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({jobId,assetId:job.assetId,catalogRecordId:job.catalogRecordId,catalogAssetId:job.catalogAssetId,sourceVersionId:job.sourceVersionId,sourceSha256:job.sourceSha256,growthSource:job.growthSource,catalogUpdateTime:job.catalogUpdateTime,sourceAnchors:job.sourceAnchors||null,photoReferences:job.photoReferences||null,stage},null,2),{flag:'wx'});
      files.push('receipt.json');
      return {directory:folder,files,arStatus:stage.evidence.arStatus,arError:stage.evidence.arError || null};
    });
  }
}

module.exports={GrowthWorkspace};
