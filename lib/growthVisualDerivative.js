/** Render reviewable transparent cutouts and distance-only crossed billboards from a growth master. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {parseGlb} = require('./plantEnhancement');
const {checkResources} = require('./plantGrowth');
const {localBlender} = require('./plantGeometry');

const run = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const VISUAL_RECIPE = 'growth-visual-four-view-crossed-billboard-v1';
const CUTOUTS = ['view-000.png','view-090.png','view-180.png','view-270.png'];
const PREVIEWS = ['glb-front.png','glb-diagonal.png','glb-wide-elevated.png','usdz-front.png','usdz-diagonal.png','usdz-wide-elevated.png'];
const VISUAL_ARTIFACTS = [...CUTOUTS,'crossed-billboard.glb','crossed-billboard.usdz',...PREVIEWS];
const PNG = Buffer.from([137,80,78,71,13,10,26,10]);

async function requireStorage(directory) {
  const disk = await fs.statfs(directory);
  let availableGb = disk.bavail*disk.bsize/1024**3;
  const capacity = path.join(os.homedir(),'Developer','claude-reports','_scripts','disk-avail.sh');
  try {
    const {stdout} = await run(capacity,[],{timeout:10000,maxBuffer:32768});
    const measured = Number(stdout.match(/avail_gb=(\d+)/)?.[1]);
    if(Number.isFinite(measured))availableGb=measured;
  } catch(error) {
    if(error.code!=='ENOENT')throw new Error('Could not determine available disk capacity.');
  }
  if(availableGb<100)throw new Error('Growth visual derivatives require at least 100 GB available storage.');
}

async function generateVisualDerivative(bytes,directory,target,options={}) {
  if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>256*1024*1024)throw new Error('Growth visual derivatives require a GLB under 256 MB.');
  parseGlb(bytes);
  if(!target||!['heightFt','spreadFt'].every(field=>Number.isFinite(target[field])&&target[field]>0))throw new Error('Exact growth-stage dimensions are required.');
  options.signal?.throwIfAborted();
  await checkResources();
  const real=await fs.realpath(directory);
  if(real!==path.resolve(directory)||!(await fs.stat(real)).isDirectory())throw new Error('Invalid visual derivative directory.');
  await requireStorage(real);
  const blender=await localBlender();
  const source=path.join(real,'master.glb');
  const config=path.join(real,'configuration.json');
  const receipt=path.join(real,'worker-receipt.json');
  const worker=path.join(__dirname,'plant-worker','growth_visual_derivative.py').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
  await fs.writeFile(source,bytes,{flag:'wx'});
  await fs.writeFile(config,JSON.stringify({target}),{flag:'wx'});
  try {
    await run(blender,['-b','-t','4','--python-exit-code','7','--python',worker,'--',source,real,config,receipt],{signal:options.signal,timeout:600000,maxBuffer:4*1024*1024});
  } catch(error) {
    const detail=await fs.readFile(receipt,'utf8').then(JSON.parse).catch(()=>null);
    throw new Error(detail?.reason||String(error.stderr||error.message).slice(-1600));
  }
  const evidence=JSON.parse(await fs.readFile(receipt,'utf8'));
  if(!evidence.verified||evidence.sourceSha256!==hash(bytes)||hash(await fs.readFile(source))!==hash(bytes)||
      JSON.stringify(evidence.target)!==JSON.stringify(target)||evidence.billboardTriangles!==4||evidence.native?.triangles!==4||
      JSON.stringify(evidence.planePivotM)!=='[0,0,0]'||Object.keys(evidence.views||{}).length!==4)throw new Error('Growth visual derivative evidence failed verification.');
  for(const [index,angle] of [0,90,180,270].entries()) {
    const view=evidence.views[String(angle)];
    if(view?.azimuthDegrees!==angle||view.file!==CUTOUTS[index]||view.elevationDegrees!==0||
        JSON.stringify(view.sizePixels)!=='[1024,1024]'||!(view.alphaCoverageFraction>0&&view.alphaCoverageFraction<1)||
        !Array.isArray(view.alphaBoundsPixelsBottomLeft)||view.alphaBoundsPixelsBottomLeft.length!==4||
        !Number.isFinite(view.worldMetersPerPixel)||view.worldMetersPerPixel<=0)throw new Error('Transparent cutout view geometry failed verification.');
  }
  const artifacts={};
  for(const name of VISUAL_ARTIFACTS) {
    const file=await fs.realpath(path.join(real,name));
    if(file!==path.join(real,name))throw new Error('Invalid visual derivative artifact path.');
    const output=await fs.readFile(file);
    const expected=evidence.artifacts?.[name];
    if(!expected||expected.sha256!==hash(output)||expected.bytes!==output.length)throw new Error('Visual derivative artifact integrity check failed.');
    if(name.endsWith('.png')&&!output.subarray(0,8).equals(PNG))throw new Error('Invalid transparent PNG artifact.');
    if(name.endsWith('.glb'))parseGlb(output);
    artifacts[name]=expected;
  }
  const checked=await run('/usr/bin/usdchecker',['--arkit',path.join(real,'crossed-billboard.usdz')],{signal:options.signal,timeout:60000,maxBuffer:1024*1024});
  return {...evidence,artifacts,recipe:VISUAL_RECIPE,candidateSha256:artifacts['crossed-billboard.glb'].sha256,
    candidateBytes:artifacts['crossed-billboard.glb'].bytes,usdzSha256:artifacts['crossed-billboard.usdz'].sha256,
    usdzBytes:artifacts['crossed-billboard.usdz'].bytes,previewSha256:artifacts['usdz-diagonal.png'].sha256,
    previewBytes:artifacts['usdz-diagonal.png'].bytes,arStatus:'verified-structure-and-bounds',usdzValidation:checked.stdout.trim(),
    representation:'distance-only-billboard',optimizationStatus:'four-triangle-distance-representation',
    automaticPromotion:false,onDevicePerformance:'unverified',reviewRequired:true,
    viewLimitation:'Four views are a pilot. Eight to twelve views may be preferable for a later multi-view distance implementation.'};
}

module.exports={generateVisualDerivative,VISUAL_RECIPE,VISUAL_ARTIFACTS,CUTOUTS,PREVIEWS};
