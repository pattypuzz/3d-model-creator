/** Isolated local Metal measurements for two reviewed, same-stage growth sets. */
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {checkResources}=require('./plantGrowth');
const run=promisify(execFile);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const workerPath=name=>path.join(__dirname,'..','scripts','metal-overdraw',name).replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);

function summarize(report, baselineHash, candidateHash) {
  if(!report||!Array.isArray(report.rows)||report.rows.length!==6)throw new Error('Metal analysis did not return six paired views.');
  if(report.calibration?.submitted!==131072||report.calibration?.alphaSurviving!==131072||report.transparentCalibration?.alphaSurviving!==0)throw new Error('Metal calibration did not pass.');
  const summary={};
  for(const [name,hash] of [['baseline',baselineHash],['candidate',candidateHash]]){
    const rows=report.rows.filter(r=>r.name===name);
    if(rows.length!==3||new Set(rows.map(r=>r.angle)).size!==3||!rows.every(r=>r.sourceSHA===hash&&[0,60,120].includes(r.angle)&&r.clippedVertexCount===0&&r.triangles===rows[0].triangles&&['submitted','alphaSurviving','alphaRejected','gpuMedianMs'].every(f=>Number.isFinite(r[f])&&r[f]>=0)))throw new Error('Metal analysis source, paired camera or metrics failed verification.');
    const mean=f=>rows.reduce((n,r)=>n+r[f],0)/rows.length;
    summary[name]={triangles:rows[0].triangles,submittedFragments:mean('submitted'),alphaSurviving:mean('alphaSurviving'),alphaRejected:mean('alphaRejected'),gpuMedianMs:mean('gpuMedianMs')};
  }
  return summary;
}

async function analyzeGrowthStages(growth,workspace,root,baselineJobId,candidateJobId,key){
  if(process.platform!=='darwin')throw new Error('Metal analysis requires macOS.');
  if(baselineJobId===candidateJobId)throw new Error('Choose a different baseline growth set.');
  const [{job:baseline},{job:candidate}]=await Promise.all([growth.load(baselineJobId),growth.load(candidateJobId)]);
  if(baseline.assetId!==candidate.assetId||baseline.catalogAssetId!==candidate.catalogAssetId||baseline.sourceSha256!==candidate.sourceSha256)throw new Error('Compare growth sets from the same exact accepted catalog source.');
  await Promise.all([growth.verifyAnchorSources(baseline,workspace),growth.verifyAnchorSources(candidate,workspace)]);
  const [before,after]=await Promise.all([growth.read(baselineJobId,key,workspace),growth.read(candidateJobId,key,workspace)]);
  const sourceIdentity=e=>({hash:e.sourceSha256,asset:e.ageSource?.assetId||baseline.assetId,catalogAsset:e.ageSource?.catalogAssetId||baseline.catalogAssetId});
  if(!/^[a-f0-9]{64}$/.test(before.evidence.sourceSha256)||JSON.stringify(sourceIdentity(before.evidence))!==JSON.stringify(sourceIdentity(after.evidence)))throw new Error('Stages must use the same verified source mesh and asset identity.');
  for(const field of ['heightFt','spreadFt']){
    const value=before.evidence.target?.[field];
    if(!Number.isFinite(value)||value<=0||value!==after.evidence.target?.[field])throw new Error('Stages must have the same positive catalog dimensions.');
  }
  const baselineHash=digest(before.bytes),candidateHash=digest(after.bytes);
  if(baselineHash===candidateHash)throw new Error('These stages contain identical model bytes.');
  await checkResources();
  await fs.mkdir(root,{recursive:true});
  const disk=await fs.statfs(root);
  let availableGB=disk.bavail*disk.bsize/1024**3;
  const capacity=path.join(require('node:os').homedir(),'Developer','claude-reports','_scripts','disk-avail.sh');
  try{const result=await run(capacity,[],{timeout:10000,maxBuffer:32768});const measured=Number(result.stdout.match(/avail_gb=(\d+)/)?.[1]);if(Number.isFinite(measured))availableGB=measured;}catch(error){if(error.code!=='ENOENT')throw error;}
  if(availableGB<100)throw new Error('Metal analysis requires at least 100 GB available storage.');
  const directory=await fs.mkdtemp(path.join(await fs.realpath(root),'metal-'));
  const inputA=path.join(directory,'baseline.glb'),inputB=path.join(directory,'candidate.glb'),cases=path.join(directory,'cases'),probe=path.join(directory,'probe');
  await Promise.all([fs.writeFile(inputA,before.bytes,{flag:'wx'}),fs.writeFile(inputB,after.bytes,{flag:'wx'})]);
  const opts={timeout:90000,maxBuffer:1024*1024};
  try{
    await run(require('./localRuntimes').standardPython(),[workerPath('prepare.py'),'--baseline',inputA,'--candidate',inputB,'--out',cases],opts);
    await run('/usr/bin/xcrun',['swiftc',workerPath('Probe.swift'),'-o',probe],opts);
    await run(probe,[cases],opts);
  }catch(error){throw new Error('Metal diagnostic unavailable: '+String(error.stderr||error.message).slice(-1600));}
  const raw=JSON.parse(await fs.readFile(path.join(cases,'results.json'),'utf8'));
  const metrics=summarize(raw,baselineHash,candidateHash);
  const receipt={schema:1,baselineJobId,candidateJobId,key,baselineHash,candidateHash,device:raw.device,resolution:raw.resolution,metrics,method:'Offscreen projected raster fragments with source alpha cutoff; no depth or real AR frame-rate estimate.',rawResultFile:path.join(cases,'results.json')};
  await fs.writeFile(path.join(directory,'receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
  return receipt;
}
module.exports={analyzeGrowthStages,summarize};
