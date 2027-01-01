const path = require('node:path');
const fs = require('node:fs/promises');
const {randomUUID} = require('node:crypto');
const {Worker, isMainThread, parentPort, workerData} = require('node:worker_threads');
const {createPrototype, restoreRepresentation, prototypeStats, choosePackingProfile} = require('./assetPrototype');

function buildAndVerify(directory, input) {
  const representations = input.representations.map(rep => ({...rep, bytes:Buffer.from(rep.bytes)}));
  const manifest = createPrototype(directory, {...input, representations}, {chunking:choosePackingProfile(representations)});
  for (const rep of representations) {
    if (!restoreRepresentation(directory, rep.id).equals(rep.bytes)) {
      throw new Error('Prototype failed exact representation verification.');
    }
  }
  return {revision:manifest.revision, chunking:manifest.chunking, contentRevision:manifest.contentRevision, stats:prototypeStats(directory), representationCount:representations.length};
}

if (!isMainThread) {
  try { parentPort.postMessage({result:buildAndVerify(workerData.directory, workerData.input)}); }
  catch (error) { parentPort.postMessage({error:error.message}); }
}

function buildOffMainThread(directory, input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {workerData:{directory,input}});
    let received = false;
    worker.once('message', ({error,result}) => {
      received = true;
      if (error) reject(new Error(error));
      else resolve(result);
    });
    worker.once('error',reject);
    worker.once('exit', code => {
      if (!received || code !== 0) reject(new Error('Prototype worker exited without a successful result (code ' + code + ')'));
    });
  });
}

// Research only. Use the same verified artifact reader as Growth Studio, but
// do not create an approved export or change any catalog or review decision.
async function createGrowthAssetPrototype(growth, workspace, root, jobId) {
  const {dir, job} = await growth.load(jobId);
  await growth.verifyAnchorSources(job, workspace, true);
  const representations = [];
  for (const stage of job.stages) {
    if (!stage.evidence) throw new Error('Growth stage has no verified artifact evidence.');
    const ownerHold=stage.ownerVisualHold || null;
    const morphologyHold=stage.evidence.componentMorphology?.visualHold || null;
    const hold = {
      status:ownerHold || morphologyHold || stage.decision==='reject' ? 'held' : 'unknown',
      reason:[ownerHold,morphologyHold,stage.decision==='reject' ? 'Stage was rejected.' : null].filter(Boolean).join(' ') ||
        'Research only; release certification not established.',
      ownerVisualHold:ownerHold,
      morphologyVisualHold:morphologyHold
    };
    let appearanceReviewStatus;
    try { appearanceReviewStatus = await growth.verifyAppearanceReview(dir,job,stage,workspace); }
    catch { appearanceReviewStatus = 'stale'; }
    const evidence = {
      source: {
        growthJobId:job.jobId,
        catalogRecordId:job.catalogRecordId,
        catalogAssetId:stage.evidence.ageSource?.catalogAssetId ?? job.catalogAssetId ?? null,
        sourceSha256:stage.evidence.sourceSha256 ?? null,
        candidateSha256:stage.evidence.candidateSha256 ?? null,
        stageKey:stage.key
      },
      quality: {
        recordedReviewDecision:stage.decision ?? null,
        appearanceReviewStatus,
        visualHold:hold,
        ageSource:stage.evidence.ageSource ?? null,
        scientificAgeStatus:stage.evidence.scientificAgeStatus ?? 'unverified',
        arStatus:stage.evidence.arStatus ?? 'unknown'
      },
      semanticProvenance: {
        kind:'model-based estimate',
        estimatedDimensions:stage.evidence.target ?? null,
        componentMorphology:stage.evidence.componentMorphology ?? null,
        appearanceReview:appearanceReviewStatus === 'stale' ? null : stage.appearanceReview ?? null
      }
    };
    for (const [format,role] of [['glb','web-mesh'],['usdz','apple-ar'],['png','model-preview']]) {
      const bytes = await growth.readArtifact(dir,stage,format);
      if (!bytes) continue;
      representations.push({
        id:stage.key + '-' + format, state:{growthStage:stage.key, season:stage.evidence.componentMorphology?.seasonProfile ?? 'unknown'},
        role, format, bytes, hold, evidence
      });
    }
  }
  const parentPath=await fs.realpath(path.dirname(root));
  const expected=path.join(parentPath,path.basename(root));
  await fs.mkdir(expected,{recursive:true});
  const rootInfo=await fs.lstat(expected);
  const rootPath=await fs.realpath(expected);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || rootPath!==expected) {
    throw new Error('Invalid prototype storage directory.');
  }
  const id=randomUUID();
  const directory=path.join(rootPath, 'research-' + id + '.morphiv');
  const staging=path.join(rootPath,'.partial-' + id);
  const result=await buildOffMainThread(staging,{assetId:job.assetId,name:job.plantName||job.catalogRecordId,representations});
  await fs.rename(staging,directory);
  return {...result,directory, status:'research-only', catalogRecordId:job.catalogRecordId};
}

module.exports = {createGrowthAssetPrototype, buildOffMainThread};
