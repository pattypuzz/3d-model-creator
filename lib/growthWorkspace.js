/** Local, reviewable growth estimates. The accepted catalog-source version stays immutable. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { generateGrowthStages, validVisualGeometryMetrics, validateGrowth, seedGrownIrisEligible, assertArVertexColorCompatibility } = require('./plantGrowth');
const { normalizeGrowthReviewIssues } = require('./catalogHub');
const { assetIdentityReview } = require('./assetIdentityReview');
const { maplePbrOriginal, MAPLE_SOURCE_SHA256 } = require('./mapleGrowthSource');
const { generateArDerivative, AR_RECIPE } = require('./growthArDerivative');
const { generateLodDerivative, LOD_RECIPE, MAPLE_MASTER_SHA256, LOD_ARTIFACTS } = require('./growthLodDerivative');
const {importPhotos,loadPhotos,readPhoto,documentedStageAppearance,documentedRepeatedAppearance} = require('./growthPhotos');

const STAGES = ['atPlanting','year1','year3','year5','year10','year20','mature'];
const JOB_ID = /^growth-[0-9a-f-]{36}$/;
const DERIVATIVE_ID = /^ar-[0-9a-f-]{36}$/;
const LOD_VIEWS = LOD_ARTIFACTS.filter(name=>name.includes('/'));
const LOD_ANGLES = [0,90,180,270];
const SHA256 = /^[a-f0-9]{64}$/;
const EARLY_STAGES = STAGES.slice(0,3);
const LATE_STAGES = STAGES.slice(3);
const hash = buffer => createHash('sha256').update(buffer).digest('hex');

class GrowthWorkspace {
  constructor(root, generate = generateGrowthStages, convertAr = generateArDerivative, convertLod = generateLodDerivative) {
    this.root = path.resolve(root);
    this.generateStages = generate;
    this.requiresVisualGeometry = generate === generateGrowthStages;
    this.convertAr = convertAr;
    this.convertLod = convertLod;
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
    this.applyOwnerVisualHolds(job);
    if (this.requiresVisualGeometry) {
      const receiptPath = path.join(dir,'receipt.json');
      const receipt = await fs.realpath(receiptPath).then(file=>{
        if (file!==receiptPath) return null;
        return fs.readFile(file,'utf8').then(JSON.parse);
      }).catch(()=>null);
      const invalidSequence = !Array.isArray(receipt?.stages) || receipt.stages.length!==job.stages.length ||
        job.stages.some((stage,index)=>{
          const recorded = receipt.stages[index];
          return !recorded || recorded.key!==stage.key || recorded.sourceSha256!==stage.evidence?.sourceSha256 ||
            recorded.candidateSha256!==stage.evidence?.candidateSha256 ||
            JSON.stringify(recorded.actual)!==JSON.stringify(stage.evidence?.actual) ||
            JSON.stringify(recorded.target)!==JSON.stringify(stage.evidence?.target) ||
            JSON.stringify(recorded.architectureComparison)!==JSON.stringify(stage.evidence?.architectureComparison) ||
            JSON.stringify(recorded.componentMorphology)!==JSON.stringify(stage.evidence?.componentMorphology) ||
            recorded.scientificAgeStatus!==stage.evidence?.scientificAgeStatus ||
            JSON.stringify(recorded.visualGeometryMetrics)!==JSON.stringify(stage.evidence?.visualGeometryMetrics);
        });
      // A changed peer may remove the only repeat link in a sequence; hold the
      // whole set until its original stage evidence is restored or regenerated.
      if (invalidSequence) for (const stage of job.stages) if (!stage.ownerVisualHold) {
        stage.ownerVisualHold='Growth stage sequence differs from the original geometry receipt. Regenerate before approval.';
      }
    }
    return {dir, job};
  }

  ageAppearanceMatches(job,stage) {
    const review=stage.appearanceReview;
    const binding=review?.binding;
    if (review?.decision !== 'pass' || !binding || binding.taxonScope !== 'exact-taxon' ||
        !job.photoReferences || binding.photoManifestSha256 !== job.photoReferences.manifestSha256 ||
        binding.candidateSha256 !== stage.evidence?.candidateSha256 ||
        binding.previewSha256 !== stage.evidence?.previewSha256 ||
        binding.sourceSha256 !== (stage.evidence?.ageSource?.sourceSha256 || job.sourceSha256)) return [];
    const assigned=job.photoReferences.assignments?.[stage.key] || [];
    const reference=job.photoReferences.references?.find(item=>item.sha256===binding.photoSha256);
    if (!reference || reference.taxonScope !== 'exact-taxon') return [];
    let matches=assigned.filter(item=>item.sha256===reference.sha256);
    if (stage.key === 'mature') {
      matches=matches.filter(item=>reference.observations?.[item.observationIndex]?.appearance==='mature-like');
    } else {
      matches=matches.filter(item=>binding.stageAgeMatch===true && item.match==='exact-landscape-age');
    }
    return matches.map(assignment=>documentedStageAppearance(reference,assignment,stage.key,stage.evidence));
  }

  hasPositiveAgeAppearanceEvidence(job,stage) {
    const matches=this.ageAppearanceMatches(job,stage);
    // A legacy photo is still valid contextual evidence. Production stage
    // acceptance requires a documented specimen, compatible measured size,
    // season, and (for timed stages) planting history and stock.
    return this.requiresVisualGeometry && job.schema===1
      ? matches.some(Boolean)
      : matches.length>0;
  }

  hasRepeatedAppearanceEvidence(job,keys) {
    const peers=keys.map(key=>job.stages.find(item=>item.key===key));
    if (!peers.every(peer=>peer && this.hasPositiveAgeAppearanceEvidence(job,peer))) return false;
    if (!this.requiresVisualGeometry || job.schema!==1) return true;
    const documented=peers.map(peer=>this.ageAppearanceMatches(job,peer).find(Boolean));
    return documentedRepeatedAppearance(documented);
  }

  applyOwnerVisualHolds(job) {
    // The owner rejected these exact source-based age sequences after examining their renders.
    // Apply the hold to saved reviews too, so an earlier acceptance cannot bypass it.
    const stagesByHash = new Map();
    for (const stage of job.stages) {
      const digest = stage.evidence?.candidateSha256;
      if (!SHA256.test(digest || '')) continue;
      const keys = stagesByHash.get(digest) || [];
      keys.push(stage.key);
      stagesByHash.set(digest,keys);
    }
    const repeatLinks = new Map(job.stages.map(stage=>[stage.key,new Set()]));
    for (const keys of stagesByHash.values()) {
      for (const key of keys) for (const peer of keys) {
        if (peer!==key) repeatLinks.get(key).add(peer);
      }
    }
    for (const stage of job.stages) {
      const comparison=stage.evidence?.architectureComparison;
      if (comparison?.status==='verified-repeat' && repeatLinks.has(comparison.previousStage)) {
        repeatLinks.get(stage.key).add(comparison.previousStage);
        repeatLinks.get(comparison.previousStage).add(stage.key);
      }
    }
    for (const [index,stage] of job.stages.entries()) {
      const seen = new Set([stage.key]);
      const pending = [stage.key];
      for (const key of pending) {
        for (const peer of repeatLinks.get(key)) {
          if (seen.has(peer)) continue;
          seen.add(peer);
          pending.push(peer);
        }
      }
      const repeatedKeys = job.stages.map(item=>item.key).filter(key=>key!==stage.key && seen.has(key));
      if (repeatedKeys.length) stage.ownerRepeatedGeometry = repeatedKeys;
      else delete stage.ownerRepeatedGeometry;
      const source = stage.evidence?.ageSource?.sourceSha256 || stage.evidence?.sourceSha256 || job.sourceSha256;
      const savedIdentityReview = stage.evidence?.ageSource?.identityReview || job.identityReview;
      // Recheck the known catalog asset identities on historical jobs, including
      // those saved before the cultivar-source discrepancy was documented.
      const currentIdentityReview = assetIdentityReview({
        catalogRecordId:job.catalogRecordId,
        catalogAssetId:stage.evidence?.ageSource?.catalogAssetId || job.catalogAssetId,
        growthReviewIssues:stage.evidence?.ageSource?.growthReviewIssues || job.growthReviewIssues
      });
      const identityReview = savedIdentityReview?.status === 'held' ? savedIdentityReview :
        currentIdentityReview.status === 'held' ? currentIdentityReview : savedIdentityReview;
      const legacyMapleConflict = !identityReview && job.catalogRecordId === 'japanese-laceleaf-maple';
      const genericMaple = source === MAPLE_SOURCE_SHA256 ||
        stage.evidence?.componentMorphology?.calibratedSourceSha256 === MAPLE_SOURCE_SHA256;
      const requiresGeometry = this.requiresVisualGeometry && job.schema===1;
      const previous = job.stages[index-1]?.evidence;
      const previousSource = previous?.ageSource?.sourceSha256 || previous?.sourceSha256 || job.sourceSha256;
      const prior = previous && previousSource===source ? previous : undefined;
      const recorded = job.evidence?.stages?.find(item=>item.key===stage.key);
      const visualGeometryVerified = validVisualGeometryMetrics(stage.evidence?.visualGeometryMetrics,source,
        stage.evidence?.candidateSha256,prior,stage.evidence?.actual) && JSON.stringify(recorded?.visualGeometryMetrics)===JSON.stringify(stage.evidence?.visualGeometryMetrics);
      const hold = genericMaple
        ? 'The calibrated source is generic green maple. Exact Abigail Rose cultivar morphology and elapsed landscape-age observations are unverified.'
        : legacyMapleConflict
          ? 'The saved Japanese laceleaf maple record predates identity review. Resolve the Abigail Rose catalog identity and source evidence before approval.'
          : identityReview?.status === 'held'
            ? identityReview.issues.map(issue=>issue.reason).join(' ')
            : source === '2effb24490d6768234e9dd64a7a6f96d789dcaf4ab4148b6e202111d2fa4f06d'
              ? 'Owner rejected the Annabelle source age sequence and unsupported late flowering implication.'
              : source === '73ee708e2e2294d69b9b421f2fccff59c92c6f57e75e9725e4f0762099110121'
                ? 'Owner rejected the trained stem morphology, rapid projected growth and age-linked flowering.'
                : source === '420da1ca8cf92571992507a4954952643ac852a152f1fa11a6403fe55fc80c71'
                  ? 'Owner rejected the repeated Douglas iris age sequence. Verify the revised clump from multiple actual views and keep flowering, elapsed age and mature survival separate.'
                  : ['e2fe6ef12236abe4d4f671cfba0c5c7746195b6b87c3c78e86c921faf58c40df',
                     '25f42918032947fd8c1a847daed6d1fd9a859dede65baab81c591b56c40668e9',
                     '8755dfdec8986bb3bd6365c2ed637c05a43b87a9bc7972154c0e4202f0e0ff6c'].includes(source)
                    ? 'The audited plant sequence requires unresolved cultivar, architecture or survival evidence; using generic growth cannot clear the visual hold.'
                    : job.stages.length>1 && stage.evidence?.architectureComparison?.scope !== 'all-earlier-stages-v1'
                      ? 'This saved age sequence lacks normalized geometry comparison evidence. Regenerate and inspect the complete sequence before approving a stage.'
                      : job.sourceAnchors?.length>1
                        ? 'The separately generated age sources have not been compared for normalized shape across the complete sequence.'
                        : requiresGeometry && !visualGeometryVerified
                          ? 'This saved stage lacks verified visual geometry comparison evidence. Regenerate and inspect the candidate before approval.'
                        : repeatedKeys.length && !this.hasRepeatedAppearanceEvidence(job,[stage.key,...repeatedKeys])
                          ? 'This stage reuses identical or normalized source geometry. A repeated mature size target is an estimate. Reviewed, age-matched observations with compatible measured dimensions and evidence of the same specimen or renewing colony in a matched season are needed to assess this repeated architecture.'
                          : (requiresGeometry||job.stages.length>1||stage.evidence?.scientificAgeStatus==='unverified') &&
                            !this.hasPositiveAgeAppearanceEvidence(job,stage)
                            ? 'A technical geometry check does not establish plant appearance at this age. Review an exact-taxon specimen with documented measurements, site, management and season, plus planting chronology and stock for timed stages. Mature appearance is contextual without elapsed age.'
                            : null;
      if (hold) stage.ownerVisualHold = hold;
      else delete stage.ownerVisualHold;
    }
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

  async readPendingPhoto(workspace, assetId, photoManifest, sha256) {
    const {manifest} = await workspace.load(assetId);
    if (!manifest.catalogRecordId || manifest.kind !== 'model3d' || manifest.provenance?.license !== 'owned')
      throw new Error('Select an owned catalog GLB.');
    if (!photoManifest || !/^[a-f0-9]{64}$/.test(photoManifest.manifestSha256 || ''))
      throw new Error('Invalid photo reference manifest hash.');
    const {receipt} = await loadPhotos(this.photoRoot, photoManifest.id, photoManifest.manifestSha256, manifest, false);
    return readPhoto(this.photoRoot, receipt.id, receipt.manifestSha256, sha256);
  }

  async verifyPhotoReferences(job) {
    if (!job.photoReferences) {
      if (job.stages.some(stage => stage.evidence.photoReferences || stage.decisionBinding?.photoManifestSha256 || stage.appearanceReview || stage.appearanceReviewSha256 || stage.appearanceReviewHistory)) throw new Error('Growth photo reference receipt is missing.');
      return;
    }
    const {receipt} = await loadPhotos(this.photoRoot,job.photoReferences.id,job.photoReferences.manifestSha256);
    if (receipt.catalogRecordId !== job.catalogRecordId || JSON.stringify(receipt) !== JSON.stringify(job.photoReferences)) throw new Error('Growth photo reference receipt differs from its imported manifest.');
    for (const stage of job.stages) {
      if (JSON.stringify(stage.evidence.photoReferences) !== JSON.stringify(receipt.assignments[stage.key])) throw new Error('Growth stage photo assignment differs from the reference receipt.');
    }
  }

  appearanceBinding(job,stage,photoSha256) {
    if(!job.photoReferences||typeof photoSha256!=='string'||!SHA256.test(photoSha256))throw new Error('Choose an imported real-photo reference.');
    const reference=job.photoReferences.references.find(item=>item.sha256===photoSha256);
    if(!reference)throw new Error('Photo reference is not in the current growth set.');
    const stageAssignments=(job.photoReferences.assignments?.[stage.key]||[]).filter(item=>item.sha256===photoSha256);
    const stageAgeMatch=stageAssignments.some(item=>item.match==='exact-landscape-age');
    return {jobId:job.jobId,key:stage.key,candidateSha256:stage.evidence.candidateSha256,
      sourceSha256:stage.evidence.ageSource?.sourceSha256||job.sourceSha256,
      previewSha256:stage.evidence.previewSha256,
      photoManifestSha256:job.photoReferences.manifestSha256,photoSha256,
      taxon:reference.taxon,taxonScope:reference.taxonScope,observations:reference.observations,
      stageAssignments,stageAgeMatch,scope:stageAgeMatch?'exact-landscape-age-reference':'appearance-context-only',
      ageVerifiedByVerdict:false,sourceUrl:reference.sourceUrl,usage:reference.usage};
  }

  appearanceHistory(stage) {
    const history=stage.appearanceReviewHistory||[];
    if(!Array.isArray(history))throw new Error('Appearance review history is invalid.');
    let previous=null;
    for(const entry of history) {
      if(!entry?.review||entry.sha256!==hash(Buffer.from(JSON.stringify(entry.review)))||
          (entry.review.previousReviewSha256!==previous&&!(previous===null&&entry.legacy===true&&entry.review.previousReviewSha256===undefined)))throw new Error('Appearance review history integrity check failed.');
      previous=entry.sha256;
    }
    return history;
  }

  async appearancePreview(dir,stage) {
    const preview=await this.readArtifact(dir,stage,'png');
    if(!preview||!preview.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('A verified growth-stage preview PNG is required for appearance review.');
    return preview;
  }

  async verifyAppearanceReview(dir,job,stage,workspace,requirePass=false) {
    const required=Boolean(job.photoReferences);
    const review=stage.appearanceReview;
    if(review===undefined&&stage.appearanceReviewSha256===undefined&&stage.appearanceReviewHistory===undefined) {
      if(required&&requirePass)throw new Error('A current real-photo appearance pass is required before approving or exporting.');
      return required?'missing':'not-required';
    }
    const history=this.appearanceHistory(stage);
    const latest=history.at(-1);
    if(!review||review.schema!==1||!['pass','needs-work'].includes(review.decision)||typeof review.notes!=='string'||review.notes.length>2000||
        typeof review.reviewedAt!=='string'||!Number.isFinite(Date.parse(review.reviewedAt))||
        stage.appearanceReviewSha256!==hash(Buffer.from(JSON.stringify(review)))||
        latest?.sha256!==stage.appearanceReviewSha256||JSON.stringify(latest.review)!==JSON.stringify(review))throw new Error('Appearance review receipt integrity check failed. Review the reference again.');
    await this.verifyPhotoReferences(job);
    if(workspace){
      const {manifest}=await workspace.load(job.assetId);
      await loadPhotos(this.photoRoot,job.photoReferences.id,job.photoReferences.manifestSha256,manifest);
    }
    if(!await this.readArtifact(dir,stage,'glb'))throw new Error('Verified growth candidate is unavailable.');
    await this.appearancePreview(dir,stage);
    const binding=this.appearanceBinding(job,stage,review.binding?.photoSha256);
    if(JSON.stringify(review.binding)!==JSON.stringify(binding))throw new Error('Appearance review is stale. Review the current candidate, preview and real photo again.');
    if(requirePass&&review.decision!=='pass')throw new Error('A current real-photo appearance pass is required before approving or exporting.');
    return review.decision;
  }

  async verifyRepeatAppearanceReviews(dir,job,stage,workspace) {
    await this.verifyAppearanceReview(dir,job,stage,workspace,true);
    for (const key of stage.ownerRepeatedGeometry || []) {
      const peer=job.stages.find(item=>item.key===key);
      if (!peer) throw new Error('A repeated growth stage is unavailable.');
      this.assertVisualAcceptanceAvailable(peer);
      await this.verifyAppearanceReview(dir,job,peer,workspace,true);
    }
  }

  async reviewAppearance(jobId,key,photoSha256,decision,notes,workspace) {
    return this.enqueue(async()=>{
      if(!['pass','needs-work'].includes(decision))throw new Error('Invalid appearance review decision.');
      if(typeof notes!=='string'||notes.length>2000)throw new Error('Appearance review notes must be text under 2,000 characters.');
      const {dir,job}=await this.load(jobId);
      const stage=job.stages.find(item=>item.key===key);
      if(!stage)throw new Error('Growth stage unavailable.');
      await this.verifyAnchorSources(job,workspace,true);
      await this.verifyPhotoReferences(job);
      const binding=this.appearanceBinding(job,stage,photoSha256);
      const {manifest}=await workspace.load(job.assetId);
      await loadPhotos(this.photoRoot,job.photoReferences.id,binding.photoManifestSha256,manifest);
      if(!await this.readArtifact(dir,stage,'glb'))throw new Error('Verified growth candidate is unavailable.');
      await this.appearancePreview(dir,stage);
      await readPhoto(this.photoRoot,job.photoReferences.id,binding.photoManifestSha256,photoSha256);
      const history=[...this.appearanceHistory(stage)];
      if(!history.length&&stage.appearanceReview&&stage.appearanceReviewSha256===hash(Buffer.from(JSON.stringify(stage.appearanceReview)))){
        // Retain a pre-history verdict for audit, but require the new preview-bound verdict for approval.
        history.push({review:stage.appearanceReview,sha256:stage.appearanceReviewSha256,legacy:true});
      }
      const review={schema:1,decision,notes,reviewedAt:new Date().toISOString(),binding,previousReviewSha256:history.at(-1)?.sha256||null};
      const sha256=hash(Buffer.from(JSON.stringify(review)));
      stage.appearanceReviewHistory=[...history,{review,sha256}];
      stage.appearanceReview=review;
      stage.appearanceReviewSha256=sha256;
      // A new real-photo verdict invalidates any previous geometry approval and
      // derived approvals tied to its reviewedAt. Require a separate fresh approval.
      if(stage.decision==='approve') {
        stage.decision=null;
        delete stage.decisionBinding;
        delete stage.reviewedAt;
      }
      this.applyOwnerVisualHolds(job);
      await this.save(dir,job);
      return job;
    });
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
      if (options.seedGrownIris && !seedGrownIrisEligible(manifest,hash(bytes))) throw new Error('Seed-grown scenario requires the verified Douglas iris source and matching species record.');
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
      if(options.componentProfile&&!young)generatedOptions.maplePbrOriginal=await maplePbrOriginal(workspace,manifest,version,bytes);
      const result = young
        ? await this.generateAnchoredSet({manifest,bytes,version},young,growth,generatedOptions)
        : await this.generateStages(bytes,this.root,growth,generatedOptions);
      const jobId=path.basename(result.directory);
      if (!JOB_ID.test(jobId) || path.dirname(await fs.realpath(result.directory)) !== await fs.realpath(this.root)) throw new Error('Invalid growth worker output.');
      const job = {schema:1,jobId,assetId,plantName:manifest.plantName || manifest.name,sourceVersionId:version.versionId,sourceSha256:version.sha256,catalogRecordId:manifest.catalogRecordId,catalogAssetId:manifest.catalogAssetId,identityReview:assetIdentityReview(manifest),growthSource:manifest.growthSource,formSource:typeof manifest.formSource==='string' && manifest.formSource.trim() ? manifest.formSource : null,growthReviewIssues:normalizeGrowthReviewIssues(manifest.growthReviewIssues),aspectRatioShift:growth.aspectRatioShift??null,catalogUpdateTime:manifest.provenance.catalogUpdateTime,createdAt:new Date().toISOString(),evidence:result.evidence,sourceAnchors:result.evidence.sourceAnchors?.map(({receipt,...anchor})=>anchor)||null,photoReferences:photos,stages:result.stages.map(stage=>({key:stage.key,evidence:{...stage.evidence,...(photos?{photoReferences:photos.assignments[stage.key]}:{})},decision:null}))};
      this.applyOwnerVisualHolds(job);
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
        sourceVersionId:source.version.versionId,sourceSha256:source.version.sha256,sourceName:source.manifest.name,identityReview:assetIdentityReview(source.manifest),growthReviewIssues:normalizeGrowthReviewIssues(source.manifest.growthReviewIssues)};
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
    if(extension==='usdz' && stage.evidence.arStatus!=='verified-structure-and-bounds') return null;
    if(extension==='usdz' && assertArVertexColorCompatibility(await this.readArtifact(dir,stage,'glb')) && !stage.evidence.usdzVertexColorVerification) return null;
    const file = await fs.realpath(path.join(dir,stage.key+'.'+extension));
    if (path.dirname(file)!==dir) throw new Error('Invalid growth artifact path.');
    const bytes = await fs.readFile(file);
    if (hash(bytes)!==expected) throw new Error('Growth artifact integrity check failed.');
    return bytes;
  }

  async read(jobId, key, workspace, includePreview=false) {
    const {dir,job}=await this.load(jobId);
    const stage=job.stages.find(item=>item.key===key);
    if (!stage) throw new Error('Growth stage unavailable.');
    if(workspace && job.photoReferences)await this.verifyAnchorSources(job,workspace);
    let appearanceReviewStatus;
    try {appearanceReviewStatus=await this.verifyAppearanceReview(dir,job,stage,workspace);}
    catch {appearanceReviewStatus='stale';}
    return {bytes:await this.readArtifact(dir,stage,'glb'),evidence:stage.evidence,appearanceReview:appearanceReviewStatus==='stale'?null:stage.appearanceReview||null,appearanceReviewStatus,appearanceReviewStale:appearanceReviewStatus==='stale',...(includePreview?{preview:await this.readArtifact(dir,stage,'png')}:{})};
  }

  async verifyAnchorSources(job,workspace,forceSingleSource=false) {
    const anchors=job.sourceAnchors?.length ? job.sourceAnchors : (forceSingleSource||job.photoReferences||job.stages.some(stage=>stage.evidence.componentMorphology)) ? [{assetId:job.assetId,sourceVersionId:job.sourceVersionId,sourceSha256:job.sourceSha256}] : [];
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
      if(decision==='approve'){
        this.assertVisualAcceptanceAvailable(stage);
        await this.verifyAnchorSources(job,workspace);
        await this.verifyPhotoReferences(job);
        await this.verifyRepeatAppearanceReviews(dir,job,stage,workspace);
      }
      stage.decision=decision;
      stage.decisionBinding={candidateSha256:stage.evidence.candidateSha256,sourceSha256:stage.evidence.ageSource?.sourceSha256||job.sourceSha256,...(job.photoReferences?{photoManifestSha256:job.photoReferences.manifestSha256,appearanceReviewSha256:stage.appearanceReviewSha256}:{})};
      stage.reviewedAt=new Date().toISOString();
      await this.save(dir,job);
      return job;
    });
  }

  assertVisualAcceptanceAvailable(stage) {
    const hold = stage.ownerVisualHold || stage.evidence?.componentMorphology?.visualHold;
    if (typeof hold === 'string' && hold.trim()) throw new Error(`Growth stage held for visual review: ${hold}`);
  }

  async approvedMaster(jobId,key,workspace) {
    const {dir,job}=await this.load(jobId);
    const stage=job.stages.find(item=>item.key===key);
    if (!stage || stage.decision!=='approve' || !stage.reviewedAt) throw new Error('Approve the growth-stage master before generating or reviewing its AR derivative.');
    this.assertVisualAcceptanceAvailable(stage);
    const sourceSha256=stage.evidence.ageSource?.sourceSha256||job.sourceSha256;
    if (stage.decisionBinding?.candidateSha256!==stage.evidence.candidateSha256 || stage.decisionBinding?.sourceSha256!==sourceSha256) throw new Error('Review the current growth-stage master again.');
    await this.verifyAnchorSources(job,workspace,true);
    await this.verifyPhotoReferences(job);
    await this.verifyRepeatAppearanceReviews(dir,job,stage,workspace);
    if (job.photoReferences && (stage.decisionBinding?.photoManifestSha256!==job.photoReferences.manifestSha256||stage.decisionBinding?.appearanceReviewSha256!==stage.appearanceReviewSha256)) throw new Error('Review the current photo reference set again.');
    const bytes=await this.readArtifact(dir,stage,'glb');
    if (!bytes) throw new Error('Verified growth-stage master is unavailable.');
    const target=stage.evidence.target;
    if (!target || JSON.stringify(target)!==JSON.stringify(job.evidence?.growth?.[key])) throw new Error('Growth-stage master target is not bound to its recorded projection.');
    return {dir,job,stage,bytes,target,sourceSha256};
  }

  async arDirectory(dir,create=false) {
    const folder=path.join(dir,'ar-derivatives');
    if(create)await fs.mkdir(folder,{recursive:true,mode:0o700});
    const resolved=await fs.realpath(folder);
    if(resolved!==folder || !(await fs.stat(resolved)).isDirectory())throw new Error('Invalid AR derivative directory.');
    return resolved;
  }

  validateArRecipe(recipe,master) {
    if(![AR_RECIPE,LOD_RECIPE].includes(recipe))throw new Error('Unsupported AR derivative recipe.');
    if(recipe===LOD_RECIPE&&(master.stage.key!=='mature'||hash(master.bytes)!==MAPLE_MASTER_SHA256))throw new Error('The moderate LOD requires the exact tested mature maple master.');
  }

  validateArEvidence(recipe,evidence,master) {
    this.validateArRecipe(recipe,master);
    const masterSha256=hash(master.bytes);
    if(!evidence||evidence.recipe!==recipe||evidence.sourceSha256!==masterSha256||
        evidence.arStatus!=='verified-structure-and-bounds'||evidence.verified!==true||evidence.usdzPlacementVerified!==true||
        evidence.alphaTextureChannelsVerified!==true||evidence.triangleGeometryVerified!==true||
        JSON.stringify(evidence.target)!==JSON.stringify(master.target))throw new Error('AR derivative conversion evidence failed verification.');
    if(recipe===AR_RECIPE) {
      if(assertArVertexColorCompatibility(master.bytes) && !evidence.usdzVertexColorVerification)throw new Error('AR derivative vertex color evidence is missing.');
      if(evidence.candidateSha256!==masterSha256)throw new Error('AR compatibility conversion changed the approved master GLB.');
      return;
    }
    if(!SHA256.test(evidence.candidateSha256)||evidence.candidateSha256===masterSha256||
        evidence.targetFraction!==.78||evidence.maxScaleActual!==1||evidence.retainedStructureComponents!==evidence.sourceStructureComponents||
        !Number.isSafeInteger(evidence.actual?.triangles)||evidence.actual.triangles<=0||evidence.actual.triangles>=evidence.source?.triangles||
        evidence.actual.triangles!==evidence.candidateTrianglesExpected||evidence.native?.triangles!==evidence.actual.triangles||
        evidence.representation!=='moderate-mesh-lod'||evidence.automaticPromotion!==false||
        !Array.isArray(evidence.silhouetteMetrics)||evidence.silhouetteMetrics.length!==4||
        !LOD_ANGLES.every((angle,index)=>evidence.silhouetteMetrics[index]?.azimuthDegrees===angle&&
          Number.isFinite(evidence.silhouetteMetrics[index].iou)&&evidence.silhouetteMetrics[index].iou>=.9&&evidence.silhouetteMetrics[index].iou<=1)||
        !LOD_ARTIFACTS.every(name=>SHA256.test(evidence.artifacts?.[name]?.sha256||'')&&
          Number.isSafeInteger(evidence.artifacts[name].bytes)&&evidence.artifacts[name].bytes>0)||
        evidence.artifacts['candidate.glb'].sha256!==evidence.candidateSha256||evidence.artifacts['candidate.usdz'].sha256!==evidence.usdzSha256||
        evidence.artifacts['preview.png'].sha256!==evidence.previewSha256)throw new Error('Moderate LOD eligibility or matched-view evidence failed verification.');
  }

  arReviewBinding(record) {
    return {masterSha256:record.masterSha256,evidenceSha256:record.evidenceSha256,
      candidateSha256:record.evidence.candidateSha256,usdzSha256:record.evidence.usdzSha256,previewSha256:record.evidence.previewSha256,
      ...(record.recipe===LOD_RECIPE?{matchedViews:Object.fromEntries(LOD_VIEWS.map(name=>[name,record.evidence.artifacts[name].sha256])),masterNativePreviewSha256:record.masterNativePreviewSha256}:{})};
  }

  async loadArDerivative(master,id) {
    if (typeof id!=='string' || !DERIVATIVE_ID.test(id)) throw new Error('Invalid AR derivative ID.');
    const base=await this.arDirectory(master.dir);
    const dir=await fs.realpath(path.join(base,id));
    if (dir!==path.join(base,id)) throw new Error('Invalid AR derivative path.');
    const file=await fs.realpath(path.join(dir,'review.json'));
    if(file!==path.join(dir,'review.json'))throw new Error('Invalid AR derivative review path.');
    const record=JSON.parse(await fs.readFile(file,'utf8'));
    if(record.schema!==1 || record.derivativeId!==id || record.jobId!==master.job.jobId || record.key!==master.stage.key ||
        record.masterSha256!==hash(master.bytes) || record.masterReviewedAt!==master.stage.reviewedAt ||
        record.masterSourceSha256!==master.sourceSha256 ||
        JSON.stringify(record.target)!==JSON.stringify(master.target) ||
        record.evidenceSha256!==hash(Buffer.from(JSON.stringify(record.evidence))) ||
        record.evidence.recipe!==record.recipe || record.evidence.sourceSha256!==record.masterSha256 ||
        JSON.stringify(record.evidence.target)!==JSON.stringify(record.target)) throw new Error('AR derivative is stale or its master binding failed.');
    this.validateArEvidence(record.recipe,record.evidence,master);
    if(record.recipe===LOD_RECIPE&&(!record.masterNativePreviewSha256||record.masterNativePreviewSha256!==master.stage.evidence.previewSha256))throw new Error('LOD native master comparison is no longer bound to the stage preview.');
    return {dir,record};
  }

  async readArArtifacts(dir,record) {
    const artifacts={};
    const inventory=record.recipe===LOD_RECIPE
      ? [...LOD_ARTIFACTS.map(name=>[name,record.evidence.artifacts[name].sha256,record.evidence.artifacts[name].bytes]),['master-native-preview.png',record.masterNativePreviewSha256]]
      : [['candidate.glb',record.evidence.candidateSha256],['candidate.usdz',record.evidence.usdzSha256],['preview.png',record.evidence.previewSha256]];
    for(const [name,expected,size] of inventory) {
      const file=await fs.realpath(path.join(dir,name));
      if(file!==path.join(dir,name))throw new Error('Invalid AR derivative artifact path.');
      const bytes=await fs.readFile(file);
      if(!expected||hash(bytes)!==expected||(size!==undefined&&size!==bytes.length))throw new Error('AR derivative artifact integrity check failed.');
      artifacts[name]=bytes;
    }
    if(record.recipe===LOD_RECIPE) {
      const copy=await fs.realpath(path.join(dir,'master.glb'));
      if(copy!==path.join(dir,'master.glb')||hash(await fs.readFile(copy))!==record.masterSha256)throw new Error('LOD master copy integrity check failed.');
    }
    return artifacts;
  }

  async generateArDerivative(jobId,key,workspace,options={}) {
    return this.enqueue(async()=>{
      const master=await this.approvedMaster(jobId,key,workspace);
      const recipe=options.recipe??AR_RECIPE;
      this.validateArRecipe(recipe,master);
      const base=await this.arDirectory(master.dir,true);
      const derivativeId='ar-'+randomUUID();
      const directory=path.join(base,derivativeId);
      await fs.mkdir(directory,{mode:0o700});
      const evidence=recipe===LOD_RECIPE
        ? await this.convertLod(master.bytes,directory,master.target,options)
        : await this.convertAr(master.bytes,directory,master.target,options);
      const masterSha256=hash(master.bytes);
      const target=master.target;
      this.validateArEvidence(recipe,evidence,master);
      let nativeMasterPreview={};
      if(recipe===LOD_RECIPE){
        const preview=await this.readArtifact(master.dir,master.stage,'png');
        if(!preview)throw new Error('The master render is required for native LOD comparison.');
        await fs.writeFile(path.join(directory,'master-native-preview.png'),preview,{flag:'wx'});
        nativeMasterPreview={masterNativePreviewSha256:hash(preview)};
      }
      const record={schema:1,derivativeId,jobId,key,recipe,masterSha256,masterSourceSha256:master.sourceSha256,...nativeMasterPreview,
        masterReviewedAt:master.stage.reviewedAt,target,evidence,evidenceSha256:hash(Buffer.from(JSON.stringify(evidence))),
        createdAt:new Date().toISOString(),decision:null};
      await this.readArArtifacts(directory,record);
      // Store a separate derivative decision file. Its master files and approval are immutable here.
      await fs.writeFile(path.join(directory,'review.json'),JSON.stringify(record,null,2),{flag:'wx'});
      return record;
    });
  }

  async listArDerivatives(jobId,key,workspace) {
    const master=await this.approvedMaster(jobId,key,workspace);
    const base=await this.arDirectory(master.dir).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!base)return [];
    const records=[];
    for(const entry of await fs.readdir(base,{withFileTypes:true})) {
      if(!entry.isDirectory() || !DERIVATIVE_ID.test(entry.name))continue;
      // A canceled, stale or invalid derivative has no active approval or available artifact.
      try {
        const {dir,record}=await this.loadArDerivative(master,entry.name);
        await this.readArArtifacts(dir,record);
        records.push(record);
      } catch {}
    }
    return records.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }

  async readArDerivative(jobId,key,derivativeId,workspace) {
    const master=await this.approvedMaster(jobId,key,workspace);
    const {dir,record}=await this.loadArDerivative(master,derivativeId);
    const artifacts=await this.readArArtifacts(dir,record);
    return {bytes:artifacts['candidate.glb'],preview:artifacts['preview.png'],evidence:record.evidence,record};
  }

  async readArLodView(jobId,key,derivativeId,angle,workspace) {
    if(!LOD_ANGLES.includes(angle))throw new Error('Invalid LOD review azimuth.');
    const approved=await this.approvedMaster(jobId,key,workspace);
    const {dir,record}=await this.loadArDerivative(approved,derivativeId);
    if(record.recipe!==LOD_RECIPE)throw new Error('The selected AR candidate has no matched LOD review views.');
    const artifacts=await this.readArArtifacts(dir,record);
    const name='view-'+String(angle).padStart(3,'0')+'.png';
    return {master:artifacts['master-views/'+name],candidate:artifacts['candidate-views/'+name],evidence:record.evidence,record};
  }

  async reviewArDerivative(jobId,key,derivativeId,decision,workspace) {
    return this.enqueue(async()=>{
      if(!['approve','reject'].includes(decision))throw new Error('Invalid AR derivative review decision.');
      const master=await this.approvedMaster(jobId,key,workspace);
      const {dir,record}=await this.loadArDerivative(master,derivativeId);
      await this.readArArtifacts(dir,record);
      record.decision=decision;
      record.decisionBinding=this.arReviewBinding(record);
      record.reviewedAt=new Date().toISOString();
      await this.save(dir,record);
      return record;
    });
  }

  async exportArDerivative(jobId,key,derivativeId,destination,workspace) {
    return this.enqueue(async()=>{
      const master=await this.approvedMaster(jobId,key,workspace);
      const {dir,record}=await this.loadArDerivative(master,derivativeId);
      const binding=record.decisionBinding;
      if(record.decision!=='approve' || !record.reviewedAt || binding?.masterSha256!==record.masterSha256 ||
          binding?.evidenceSha256!==record.evidenceSha256 || binding?.candidateSha256!==record.evidence.candidateSha256 ||
          binding?.usdzSha256!==record.evidence.usdzSha256 || binding?.previewSha256!==record.evidence.previewSha256 ||
          (record.recipe===LOD_RECIPE&&(JSON.stringify(binding?.matchedViews)!==JSON.stringify(this.arReviewBinding(record).matchedViews)||binding?.masterNativePreviewSha256!==record.masterNativePreviewSha256)))throw new Error('Approve this separate AR derivative before exporting.');
      const artifacts=await this.readArArtifacts(dir,record);
      const folder=path.join(await fs.realpath(destination),jobId+'-'+key+'-'+derivativeId);
      await fs.mkdir(folder);
      const files=[];
      for(const [source,ext] of [['candidate.glb','glb'],['candidate.usdz','usdz'],['preview.png','png']]) {
        const name=key+'.'+ext;
        await fs.writeFile(path.join(folder,name),artifacts[source],{flag:'wx'});
        files.push(name);
      }
      if(record.recipe===LOD_RECIPE) {
        for(const name of [...LOD_VIEWS,'master-native-preview.png']) {
          await fs.mkdir(path.dirname(path.join(folder,name)),{recursive:true});
          await fs.writeFile(path.join(folder,name),artifacts[name],{flag:'wx'});
          files.push(name);
        }
      }
      const source=master.stage.evidence.ageSource||master.job;
      await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({jobId,key,assetId:source.assetId,
        catalogRecordId:master.job.catalogRecordId,catalogAssetId:source.catalogAssetId,
        sourceVersionId:source.sourceVersionId,sourceSha256:master.sourceSha256,ageSource:master.stage.evidence.ageSource||null,
        masterApproval:master.stage.decisionBinding,derivative:record},null,2),{flag:'wx'});
      files.push('receipt.json');
      return {directory:folder,files,arStatus:record.evidence.arStatus};
    });
  }

  async export(jobId,key,destination,workspace,options={}) {
    return this.enqueue(async()=>{
      const {dir,job}=await this.load(jobId);
      const stage=job.stages.find(item=>item.key===key);
      if (!stage || stage.decision!=='approve') throw new Error('Approve the growth stage before exporting.');
      this.assertVisualAcceptanceAvailable(stage);
      if(options.masterOnly)await this.approvedMaster(jobId,key,workspace);
      await this.verifyAnchorSources(job,workspace);
      await this.verifyPhotoReferences(job);
      await this.verifyRepeatAppearanceReviews(dir,job,stage,workspace);
      if(job.photoReferences && (stage.decisionBinding?.photoManifestSha256!==job.photoReferences.manifestSha256||stage.decisionBinding?.appearanceReviewSha256!==stage.appearanceReviewSha256)) throw new Error('Review the current photo reference set before export.');
      if((job.sourceAnchors?.length||stage.evidence.componentMorphology||job.photoReferences)&&(stage.decisionBinding?.candidateSha256!==stage.evidence.candidateSha256||
          stage.decisionBinding?.sourceSha256!==(stage.evidence.ageSource?.sourceSha256||job.sourceSha256)))throw new Error('This approval does not bind the current age source and artifact. Review it again.');
      const artifacts = {};
      for(const ext of options.masterOnly?['glb','png']:['glb','usdz','png']){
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
      const source=options.masterOnly?(stage.evidence.ageSource||job):job;
      await fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({jobId,assetId:source.assetId,catalogRecordId:job.catalogRecordId,catalogAssetId:source.catalogAssetId,sourceVersionId:source.sourceVersionId,sourceSha256:source.sourceSha256,growthSource:job.growthSource,formSource:job.formSource??null,growthReviewIssues:normalizeGrowthReviewIssues(stage.evidence.ageSource?.growthReviewIssues??job.growthReviewIssues).filter(issue=>!issue.assetId||issue.assetId===(stage.evidence.ageSource?.catalogAssetId??source.catalogAssetId)),aspectRatioShift:job.aspectRatioShift??job.evidence?.growth?.aspectRatioShift??null,catalogUpdateTime:job.catalogUpdateTime,sourceAnchors:job.sourceAnchors||null,photoReferences:job.photoReferences||null,exportRole:options.masterOnly?'high-detail-master':'legacy-stage',stage},null,2),{flag:'wx'});
      files.push('receipt.json');
      return {directory:folder,files,arStatus:options.masterOnly?'not-requested':stage.evidence.arStatus,arError:options.masterOnly?null:stage.evidence.arError || null};
    });
  }
}

module.exports={GrowthWorkspace};
