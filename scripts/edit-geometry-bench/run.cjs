/**
 * node scripts/edit-geometry-bench/run.cjs MANIFEST_JSON NEW_OUTPUT_DIR
 * Manifest fields: {models:[{id,original,reference,controls:[nodeNames],
 * profiles:[{id,file,uneditedOnly?,analyticCards?,batchedControls?}]}], resolution?:256,
 * viewSet?:'training'|'heldout'|'confirmation'|'challenge'|'delivery'|'all',
 * measureTiming?:boolean, timingResolutions?:[512,1024], timingRounds?:6, timingFramesPerBatch?:12, thresholds?:{foregroundMAE,
 * foregroundIoU,globalDisagreement,localDisagreement,minTilePixels}}
 * Input GLB paths are resolved relative to the manifest. Binary mask files in
 * the report contain one little-endian uint16 per sample, lower-left origin,
 * control bit i corresponds to controls[i], permanent coverage is bit n.
 */
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');

const [manifestPath,outputPath]=process.argv.slice(2);

const mime={'.html':'text/html; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.wasm':'application/wasm','.glb':'model/gltf-binary'};
const allowedThreeFiles=[
  'build/three.module.js',
  'examples/jsm/loaders/GLTFLoader.js',
  'examples/jsm/loaders/DRACOLoader.js',
  'examples/jsm/loaders/KTX2Loader.js',
  'examples/jsm/utils/BufferGeometryUtils.js',
  'examples/jsm/utils/WorkerPool.js',
  'examples/jsm/libs/meshopt_decoder.module.js',
  'examples/jsm/libs/ktx-parse.module.js',
  'examples/jsm/libs/zstddec.module.js',
  'examples/jsm/libs/basis/basis_transcoder.js',
  'examples/jsm/libs/basis/basis_transcoder.wasm',
  'examples/jsm/libs/draco/gltf/draco_decoder.js',
  'examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js',
  'examples/jsm/libs/draco/gltf/draco_decoder.wasm',
];
function sha256(file) {return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
function requireId(id,label) {
  if (typeof id!=='string' || !id.length || id.length>128 || id.includes('\0')) throw new Error(`Invalid ${label} identifier`);
  return id;
}
function resolveGlb(directory,value,label) {
  if (typeof value!=='string' || !value.length || path.extname(value).toLowerCase()!=='.glb') throw new Error(`Expected GLB for ${label}`);
  const file=fs.realpathSync(path.resolve(directory,value));
  const stat=fs.statSync(file);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
  return {path:file,bytes:stat.size,sha256:sha256(file)};
}
function readManifest() {
  const source=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  const directory=path.dirname(path.resolve(manifestPath));
  const resolution=source.resolution ?? 256;
  if (!Number.isInteger(resolution) || resolution<128 || resolution>1024) throw new Error('resolution must be an integer from 128 to 1024');
  const viewSet=source.viewSet ?? 'all';
  if (!['training','heldout','confirmation','challenge','delivery','all'].includes(viewSet)) throw new Error('viewSet must be training, heldout, confirmation, challenge, delivery, or all');
  const timingResolutions=source.timingResolutions ?? [512];
  const timingRounds=source.timingRounds ?? 6;
  const timingFramesPerBatch=source.timingFramesPerBatch ?? 12;
  if (!Array.isArray(timingResolutions) || !timingResolutions.length || new Set(timingResolutions).size!==timingResolutions.length || timingResolutions.some(size=>![512,1024].includes(size))) throw new Error('timingResolutions must contain distinct resolutions from [512,1024]');
  if (!Number.isInteger(timingRounds) || timingRounds<6 || timingRounds>24 || timingRounds%6!==0) throw new Error('timingRounds must be 6, 12, 18, or 24');
  if (!Number.isInteger(timingFramesPerBatch) || timingFramesPerBatch<6 || timingFramesPerBatch>60) throw new Error('timingFramesPerBatch must be an integer from 6 to 60');
  const thresholds={foregroundMAE:4,foregroundIoU:0.97,globalDisagreement:0.035,localDisagreement:0.15,minTilePixels:64,controlIoU:0.90,revealedIoU:0.90,minRevealPixels:64,localColorMAE:12,localColorIoU:0.90,sparseCoverageMismatch:4,...source.thresholds};
  // These alternate field names accommodate earlier experiment manifests.
  if (source.colorThreshold!==undefined) thresholds.foregroundMAE=source.colorThreshold;
  if (source.iouThreshold!==undefined) thresholds.foregroundIoU=source.iouThreshold;
  if (source.visibilityThreshold!==undefined) thresholds.globalDisagreement=source.visibilityThreshold;
  for (const key of ['foregroundIoU','globalDisagreement','localDisagreement','controlIoU','revealedIoU','localColorIoU']) if (!(Number.isFinite(thresholds[key]) && thresholds[key]>=0 && thresholds[key]<=1)) throw new Error(`Invalid ${key}`);
  for (const key of ['foregroundMAE','localColorMAE']) if (!(Number.isFinite(thresholds[key]) && thresholds[key]>=0 && thresholds[key]<=255)) throw new Error(`Invalid ${key}`);
  for (const key of ['minTilePixels','minRevealPixels','sparseCoverageMismatch']) if (!(Number.isInteger(thresholds[key]) && thresholds[key]>=1)) throw new Error(`Invalid ${key}`);
  if (!Array.isArray(source.models)||!source.models.length) throw new Error('Manifest must declare models');
  const models=source.models.map(model=>{
    const id=requireId(model.id,'model');
    const controls=model.controls;
    if (!Array.isArray(controls) || controls.length<1 || controls.length>8 || new Set(controls).size!==controls.length) throw new Error(`${id}: provide one to eight distinct control node names`);
    for (const control of controls) requireId(control,'control');
    if (!Array.isArray(model.profiles) || !model.profiles.length) throw new Error(`${id}: provide at least one profile`);
    const profiles=model.profiles.map(profile=>({id:requireId(profile.id,'profile'),file:resolveGlb(directory,profile.file,`${id}/${profile.id}`),uneditedOnly:profile.uneditedOnly===true,analyticCards:profile.analyticCards===true,batchedControls:profile.batchedControls===true}));
    if (new Set(profiles.map(profile=>profile.id)).size!==profiles.length) throw new Error(`${id}: duplicate profile identifier`);
    return {id,controls,original:resolveGlb(directory,model.original,`${id}/original`),reference:resolveGlb(directory,model.reference,`${id}/reference`),profiles};
  });
  if (new Set(models.map(model=>model.id)).size!==models.length) throw new Error('Duplicate model identifier');
  return {models,options:{resolution,viewSet,thresholds,measureTiming:source.measureTiming===true,timingResolutions,timingRounds,timingFramesPerBatch}};
}
function serve(routes) {
  return http.createServer((request,response)=>{
    try {
      if (request.method!=='GET') {response.writeHead(405).end('Method not allowed');return;}
      const url=new URL(request.url,'http://localhost');
      const file=routes.get(url.pathname);
      if (!file) {response.writeHead(404).end('Missing resource');return;}
      const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      let stat;
      try {stat=fs.fstatSync(fd);} catch(error) {fs.closeSync(fd);throw error;}
      if (!stat.isFile()) {fs.closeSync(fd);response.writeHead(404).end('Missing file');return;}
      response.writeHead(200,{'Content-Type':mime[path.extname(file)]||'application/octet-stream','Content-Length':stat.size,'Cache-Control':'no-store'});
      const stream=fs.createReadStream(file,{fd,autoClose:true});
      response.once('close',()=>stream.destroy());
      stream.on('error',()=>response.destroy()).pipe(response);
    } catch(error) {
      if (response.headersSent) response.destroy();else response.writeHead(404).end('File unavailable');
    }
  });
}
function saveMaskFiles(masks,output,prefix,resolution) {
  if (!masks) return [];
  return masks.map((sample,index)=>{
    const bytes=Buffer.from(sample.base64,'base64');
    if (bytes.length!==resolution*resolution*2) throw new Error(`Malformed blocker data for ${sample.view}`);
    const file=`${prefix}-view-${index}.u16le`;
    fs.writeFileSync(path.join(output,file),bytes,{flag:'wx'});
    return {view:sample.view,file,bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  });
}
async function main() {
  const {app,BrowserWindow}=require('electron');
  const {models,options}=readManifest();
  const output=path.resolve(outputPath);
  fs.mkdirSync(output,{recursive:true});
  if (fs.readdirSync(output).length) throw new Error('Benchmark output directory must be empty');
  const routes=new Map([
    ['/render.html',fs.realpathSync(path.join(__dirname,'render.html'))],
    ['/render.mjs',fs.realpathSync(path.join(__dirname,'render.mjs'))],
    ['/batch.mjs',fs.realpathSync(path.join(__dirname,'batch.mjs'))],
  ]);
  const three=fs.realpathSync(path.join(__dirname,'../../node_modules/three'));
  for (const relative of allowedThreeFiles) routes.set(`/three/${relative}`,fs.realpathSync(path.join(three,relative)));
  const report={schemaVersion:2,gateVersion:'edit-aware-fidelity-v2',manifest:path.resolve(manifestPath),options,methods:{
    maskEncoding:'one little-endian uint16 per pixel, bottom row first; bit i = controls[i]; bit n = permanent coverage',
    coverage:'single binary samples at fixed resolution, drawn independently using original alpha factors, UVs, decoded textures and MASK discard; unknown BLEND/transmission unsupported',
    visibility:'all hide subsets; subset zeta of raw, candidate and union blocker histograms; background-visible XOR and newly-revealed XOR; denominator is pixels covered by either model before edits',
    local:'8x8 grid with min occupied samples and exact subset test, including sparse occupied tiles: reject >=4 coverage-XOR samples by default; direct per-control IoU and revealed-only IoU gate on sufficiently sampled reveals',
    color:'actual lit color renders at independently predeclared positions, including a control-focused closeup; RGB MAE over union of independently rasterized foreground, foreground IoU over same masks; global and tilewise MAE/IoU plus sparse coverage-XOR gate; all singles and selected pair hide/reveal sequences; exact independent raw repeat and original-to-partitioned baseline parity required',
    sampling:'static GLB geometry at authored pose; training, heldout, and confirmation sets are disjoint and predetermined, source frame fixed, edit sequence chosen using only training reference control coverage',
    analyticCards:'Opt-in custom research renderer only. FLOAT VEC2 _MORPHIV_CARD_CLIP perspective-correct varying clips extended triangles before the original texture alpha test; actual color/mask shader draws counted. No stock GLB rendering or compatibility claim.',
    batchedControls:'Opt-in custom renderer batching compatible drawables with visibility controlled by selected index spans. The same correctness and edit gates apply.',
    timing:'Balanced alternating warm beauty-render batches at fixed delivery-wide camera and configured 512/1024 resolutions. Renderer submission and synchronized completion are milliseconds per frame, with one gl.finish after each batch and no pixel readback. Each GPU elapsed query must resolve before the next role is submitted; only complete nondisjoint rounds are retained. Paired ratios are source/candidate and source/source-repeat per round. Edit transitions separately include visibility selection, render submission and completion. Load timing includes uncached local HTTP fetch, GLTFLoader parse/decode, validation, and the first completed beauty draw in a shared warm browser context. These measurements do not represent presentation or device FPS.',
    negatives:'An actual enlarged/translated control must fail both visibility and rendered color; actual omission of the smallest reference-visible control must independently fail direct control IoU',
    limits:'Geometric screen visibility only, no inferred physics or receiver ordering; binary masks reject BLEND; results apply to sampled camera positions, not continuous directions',
  },models:[]};
  const saveReport=()=>fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));
  saveReport();
  await app.whenReady();
  const server=serve(routes);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const origin=`http://127.0.0.1:${server.address().port}`;
  const maxResolution=Math.max(options.resolution,...(options.measureTiming ? options.timingResolutions : []));
  const window=new BrowserWindow({width:Math.max(560,maxResolution+40),height:Math.max(560,maxResolution+40),show:false,
    webPreferences:{backgroundThrottling:false,nodeIntegration:false,contextIsolation:true,sandbox:true}});
  const wc=window.webContents;
  wc.on('console-message',(_event,level,message)=>{ if (level>=2) console.error(`renderer ${level}: ${message}`); });
  wc.on('render-process-gone',(_event,details)=>console.error('Renderer process gone',details));
  let failure=false;
  try {
    await window.loadURL(`${origin}/render.html`);
    report.environment=await wc.executeJavaScript(`new Promise((resolve,reject)=>{
      const started=performance.now();
      const poll=()=>window.benchmarkError ? reject(new Error(window.benchmarkError)) : window.benchmarkEnvironment ? resolve(window.benchmarkEnvironment) :
        performance.now()-started>15000 ? reject(new Error('Renderer modules did not initialize')) : setTimeout(poll,50);
      poll();
    })`);
    report.environment.gpuFeatures=app.getGPUFeatureStatus();
    for (const [modelIndex,model] of models.entries()) {
      const prefix=`model-${modelIndex}`;
      const register=(file,role)=>{const route=`/inputs/${prefix}/${role}.glb`;routes.set(route,file.path);return origin+route;};
      const browserInput={id:model.id,controls:model.controls,original:register(model.original,'original'),reference:register(model.reference,'reference'),
        profiles:model.profiles.map((profile,index)=>({id:profile.id,file:register(profile.file,`profile-${index}`),uneditedOnly:profile.uneditedOnly,analyticCards:profile.analyticCards,batchedControls:profile.batchedControls}))};
      console.log(`Rendering ${model.id} (${options.viewSet}, ${model.profiles.length} profiles, ${model.controls.length} controls)`);
      let result;
      try {
        result=await wc.executeJavaScript(`window.benchmarkModel(${JSON.stringify(browserInput)},${JSON.stringify(options)})`);
        result.inputs={original:model.original,reference:model.reference,profiles:model.profiles};
        result.referenceMaskFiles=saveMaskFiles(result.referenceMasks,output,`${prefix}-reference`,options.resolution);
        delete result.referenceMasks;
        for (const [index,profile] of result.profiles.entries()) {
          profile.maskFiles=saveMaskFiles(profile.masks,output,`${prefix}-profile-${index}`,options.resolution);
          delete profile.masks;
        }
        result.contactSheets=result.contactSheets.map((sheet,index)=>{
          const file=`${prefix}-sheet-${index}.png`;
          const bytes=Buffer.from(sheet.png,'base64');
          if (bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a') throw new Error('Malformed rendered PNG');
          fs.writeFileSync(path.join(output,file),bytes,{flag:'wx'});
          return {profile:sheet.profile,view:sheet.view,file};
        });
      } catch(error) {result={id:model.id,controls:model.controls,inputs:model,error:error.stack||String(error),pass:false};}
      report.models.push(result);
      saveReport();
      if (result.error||!result.rawRepeatPass||!result.partitionParityPass||!result.plantedMutation?.detected||result.profiles?.some(profile=>profile.error)) failure=true;
      console.log(JSON.stringify({id:model.id,partitionParityPass:result.partitionParityPass,rawRepeatPass:result.rawRepeatPass,mutantDetected:result.plantedMutation?.detected,
        profiles:result.profiles?.map(profile=>({id:profile.id,pass:profile.pass,error:profile.error})),error:result.error}));
      // Distinguish a rejected candidate (normal experiment result) from a
      // measurement fault or a planted mutant that the gate failed to catch.
    }
    report.complete=true;
    report.measurementErrors=failure;
    saveReport();
    console.log(path.join(output,'report.json'));
  } catch (error) {
    failure=true;
    report.error=error.stack||String(error);
    report.measurementErrors=true;
    saveReport();
    console.error(report.error);
  } finally {
    if (!window.isDestroyed()) {
      if (!wc.isDestroyed() && !wc.isCrashed()) {
        try {await wc.executeJavaScript('window.disposeBenchmark?.()');}
        catch(error) {console.error('Renderer cleanup failed',error);}
      }
      window.destroy();
    }
    server.close();
    app.exit(failure?1:0);
  }
}

if (!manifestPath || !outputPath) throw new Error('Provide a manifest JSON and new empty output directory');
if (!process.versions.electron) {
  const child=spawnSync(require('electron'),[__filename,path.resolve(manifestPath),path.resolve(outputPath)],{stdio:'inherit'});
  if (child.error) throw child.error;
  process.exitCode=child.status===null ? 1 : child.status;
} else {
  main().catch(error=>{console.error(error.stack||String(error));require('electron').app.exit(1);});
}
