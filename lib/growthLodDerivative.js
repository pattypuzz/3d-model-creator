/** Exact-source moderate maple LOD, subject to four-view silhouette and native geometry verification. */
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {parseGlb}=require('./plantEnhancement');
const {checkResources}=require('./plantGrowth');
const {localBlender}=require('./plantGeometry');

const run=promisify(execFile);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const LOD_RECIPE='growth-lod-maple-moderate-v1';
const MAPLE_MASTER_SHA256='5bc261c3166132572d7f7dfbf71a2de50f68618095cae7d3cace812b0a9e02a4';
const VIEWS=['view-000.png','view-090.png','view-180.png','view-270.png'];
const LOD_ARTIFACTS=['candidate.glb','candidate.usdz','preview.png',...VIEWS.map(name=>'master-views/'+name),...VIEWS.map(name=>'candidate-views/'+name)];
const PNG=Buffer.from([137,80,78,71,13,10,26,10]);

async function requireStorage(directory) {
  const disk=await fs.statfs(directory);
  let availableGb=disk.bavail*disk.bsize/1024**3;
  const capacity=path.join(os.homedir(),'Developer','claude-reports','_scripts','disk-avail.sh');
  try {
    const {stdout}=await run(capacity,[],{timeout:10000,maxBuffer:32768});
    const measured=Number(stdout.match(/avail_gb=(\d+)/)?.[1]);
    if(Number.isFinite(measured))availableGb=measured;
  } catch(error) {
    if(error.code!=='ENOENT')throw new Error('Could not determine available disk capacity.');
  }
  if(availableGb<100)throw new Error('Growth LOD requires at least 100 GB available storage.');
}

async function generateLodDerivative(bytes,directory,target,options={}) {
  if(!Buffer.isBuffer(bytes)||hash(bytes)!==MAPLE_MASTER_SHA256)throw new Error('The moderate LOD requires the exact tested mature maple master.');
  parseGlb(bytes);
  if(!target||!['heightFt','spreadFt'].every(field=>Number.isFinite(target[field])&&target[field]>0))throw new Error('Exact mature growth-stage dimensions are required.');
  options.signal?.throwIfAborted();
  await checkResources();
  const real=await fs.realpath(directory);
  if(real!==path.resolve(directory)||!(await fs.stat(real)).isDirectory())throw new Error('Invalid growth LOD directory.');
  await requireStorage(real);
  const blender=await localBlender();
  const source=path.join(real,'master.glb');
  const config=path.join(real,'configuration.json');
  const receipt=path.join(real,'worker-receipt.json');
  const worker=path.join(__dirname,'plant-worker','growth_maple_lod.py').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
  await fs.writeFile(source,bytes,{flag:'wx'});
  await fs.writeFile(config,JSON.stringify({target}),{flag:'wx'});
  try {
    await run(blender,['-b','-t','4','--python-exit-code','7','--python',worker,'--',source,real,config,receipt],{signal:options.signal,timeout:600000,maxBuffer:4*1024*1024});
  } catch(error) {
    const detail=await fs.readFile(receipt,'utf8').then(JSON.parse).catch(()=>null);
    throw new Error(detail?.reason||String(error.stderr||error.message).slice(-1600));
  }
  const evidence=JSON.parse(await fs.readFile(receipt,'utf8'));
  const metrics=evidence.silhouetteMetrics;
  if(!evidence.verified||evidence.sourceSha256!==MAPLE_MASTER_SHA256||hash(await fs.readFile(source))!==MAPLE_MASTER_SHA256||
      JSON.stringify(evidence.target)!==JSON.stringify(target)||evidence.targetFraction!==.78||evidence.maxScaleActual!==1||
      evidence.retainedStructureComponents!==evidence.sourceStructureComponents||
      evidence.actual?.triangles!==evidence.candidateTrianglesExpected||evidence.actual?.triangles>=evidence.source?.triangles||
      evidence.native?.triangles!==evidence.actual?.triangles||!evidence.alphaTextureChannelsVerified||!evidence.usdzPlacementVerified||
      !evidence.triangleGeometryVerified||!Array.isArray(metrics)||metrics.length!==4||
      ![0,90,180,270].every((angle,index)=>metrics[index]?.azimuthDegrees===angle&&Number.isFinite(metrics[index].iou)&&metrics[index].iou>=.9&&metrics[index].iou<=1))throw new Error('Moderate maple LOD evidence failed eligibility verification.');
  const artifacts={};
  for(const name of LOD_ARTIFACTS) {
    const file=await fs.realpath(path.join(real,name));
    if(file!==path.join(real,name))throw new Error('Invalid LOD artifact path.');
    const bytes=await fs.readFile(file);
    const expected=evidence.artifacts?.[name];
    if(!expected||expected.sha256!==hash(bytes)||expected.bytes!==bytes.length)throw new Error('LOD artifact integrity check failed.');
    if(name.endsWith('.png')&&!bytes.subarray(0,8).equals(PNG))throw new Error('LOD image is not a PNG.');
    if(name.endsWith('.glb'))parseGlb(bytes);
    artifacts[name]=expected;
  }
  const checked=await run('/usr/bin/usdchecker',['--arkit',path.join(real,'candidate.usdz')],{signal:options.signal,timeout:60000,maxBuffer:1024*1024});
  return {...evidence,recipe:LOD_RECIPE,artifacts,candidateSha256:artifacts['candidate.glb'].sha256,candidateBytes:artifacts['candidate.glb'].bytes,
    usdzSha256:artifacts['candidate.usdz'].sha256,usdzBytes:artifacts['candidate.usdz'].bytes,
    previewSha256:artifacts['preview.png'].sha256,previewBytes:artifacts['preview.png'].bytes,
    minimumSilhouetteIoU:Math.min(...metrics.map(view=>view.iou)),arStatus:'verified-structure-and-bounds',usdzValidation:checked.stdout.trim(),
    representation:'moderate-mesh-lod',optimizationStatus:'source-specific-moderate-card-thinning',automaticPromotion:false,
    onDevicePerformance:'unverified',reviewRequired:true};
}

module.exports={generateLodDerivative,LOD_RECIPE,MAPLE_MASTER_SHA256,LOD_ARTIFACTS};
