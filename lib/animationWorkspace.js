/** Local animation candidates. Originals and accepted versions remain immutable. */
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID, createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {parseGlb} = require('./plantEnhancement');
const {localBlender} = require('./plantGeometry');
const {checkResources, assertArVertexColorCompatibility} = require('./plantGrowth');

const run = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const MODES = new Set(['wind','growth','season','flower']);
const ID = /^animation-[a-f0-9-]{36}$/;
const LIMIT = 256*1024*1024;
const worker = name => path.join(__dirname,'plant-worker',name).replace(
  path.sep+'app.asar'+path.sep,path.sep+'app.asar.unpacked'+path.sep);

function workerFailure(error) {
  const diagnostic = [error.stderr,error.stdout,error.message].filter(Boolean).join('\n');
  const reason = diagnostic.split(/\r?\n/).reverse().find(line => /^(?:ValueError|RuntimeError):\s+/.test(line));
  if (reason) return reason.replace(/^(?:ValueError|RuntimeError):\s+/, '').slice(0, 400);
  if (error.killed || error.signal) return 'Animation generation stopped before completing. Try again when the Mac is idle.';
  return 'Local animation generation failed. Try another source or motion.';
}

function settings(mode, options={}) {
  if (!MODES.has(mode)) throw new Error('Choose a supported animation mode.');
  const duration = options.duration ?? 6, intensity = options.intensity ?? .75;
  if (!Number.isFinite(duration) || duration < 1 || duration > 60 ||
      !Number.isFinite(intensity) || intensity <= 0 || intensity > 1) throw new Error('Choose 1–60 seconds and a positive intensity up to 100%.');
  return {mode,duration,intensity};
}

function verifyClip(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > LIMIT) throw new Error('Animation GLB is too large.');
  const {json,remaining} = parseGlb(bytes);
  const clip = json.animations?.[0];
  if(json.animations?.length!==1)throw new Error('Expected one independently reviewed animation clip.');
  if (!clip?.channels?.length || !clip.samplers?.length || !clip.channels.some(channel=>channel.target?.path==='weights') ||
      !json.meshes.some(mesh=>mesh.primitives.some(primitive=>primitive.targets?.length))) throw new Error('Generated GLB has no morph animation.');
  function floats(index,type='SCALAR'){
    const components=type==='VEC4'?4:1;
    const a=json.accessors?.[index],v=json.bufferViews?.[a?.bufferView];
    const stride=v?.byteStride??components*4,offset=(v?.byteOffset??0)+(a?.byteOffset??0);
    if(!a||a.type!==type||a.componentType!==5126||a.sparse||!v||v.buffer!==0||
      !Number.isSafeInteger(a.count)||a.count<2||a.count>1000000||!Number.isSafeInteger(stride)||stride<components*4||
      !Number.isSafeInteger(offset)||offset<0||offset+(a.count-1)*stride+components*4>json.buffers[0].byteLength||
      (a.byteOffset??0)+(a.count-1)*stride+components*4>v.byteLength)throw new Error('Invalid animation timeline buffer.');
    const values=Array.from({length:a.count*components},(_,i)=>remaining.readFloatLE(8+offset+Math.floor(i/components)*stride+(i%components)*4));
    if(!values.every(Number.isFinite))throw new Error('Nonfinite animation timeline.');
    return values;
  }
  let duration=0,colorChannels=0;
  const colorCurve=clip.extras?.iscapeSeasonColor;
  const colorMaterials=new Set();
  let geometryDuration=0,colorDuration=0;
  const geometryRanges=[],colorRanges=[];
  for(const channel of clip.channels){
    if(channel.target?.path==='pointer'){
      const pointer=channel.target.extensions?.KHR_animation_pointer?.pointer;
      const material=/^\/materials\/(\d+)\/pbrMetallicRoughness\/baseColorFactor$/.exec(pointer||'');
      const sampler=clip.samplers[channel.sampler];
      if(!material||!json.materials?.[Number(material[1])]?.name?.startsWith('Illustrative autumn foliage')||
        !sampler||sampler.interpolation!=='LINEAR'||colorMaterials.has(Number(material[1]))||!json.extensionsUsed?.includes('KHR_animation_pointer'))throw new Error('Unsupported animated material channel.');
      const times=floats(sampler.input),values=floats(sampler.output,'VEC4');
      if(times[0]<0||times.some((t,i)=>i&&t<=times[i-1])||values.length!==4*times.length||
        values.some(v=>v<0||v>1)||!values.some((v,i)=>i>=4&&i%4!==3&&Math.abs(v-values[i%4])>1e-6)||
        values.some((v,i)=>i%4===3&&Math.abs(v-(json.materials[Number(material[1])].pbrMetallicRoughness?.baseColorFactor?.[3]??1))>1e-6))throw new Error('Invalid seasonal color animation.');
      const curve=colorCurve?.materials?.find(m=>m.materialIndex===Number(material[1]));
      if(!curve||colorCurve.timesSeconds?.length!==times.length||curve.factors?.length!==times.length||
        times.some((time,i)=>!Number.isFinite(colorCurve.timesSeconds[i])||Math.abs(time-colorCurve.timesSeconds[i])>1e-5)||
        curve.factors.some((row,i)=>!Array.isArray(row)||row.length!==4||row.some((v,k)=>!Number.isFinite(v)||Math.abs(v-values[i*4+k])>1e-5)))throw new Error('Seasonal preview color curve differs from its export animation.');
      colorMaterials.add(Number(material[1]));colorRanges.push([times[0],times.at(-1)]);colorDuration=Math.max(colorDuration,times.at(-1)-times[0]);
      duration=Math.max(duration,colorDuration);colorChannels++;continue;
    }
    if(channel.target?.path!=='weights')throw new Error('Unexpected animation channel.');
    const node=json.nodes?.[channel.target.node],mesh=json.meshes?.[node?.mesh],sampler=clip.samplers[channel.sampler];
    const targets=mesh?.primitives?.[0]?.targets?.length;
    if(!targets||!mesh.primitives.every(p=>p.targets?.length===targets)||!sampler||!['LINEAR','STEP'].includes(sampler.interpolation||'LINEAR'))throw new Error('Invalid morph target animation.');
    const times=floats(sampler.input),values=floats(sampler.output);
    if(times[0]<0||times.some((t,i)=>i&&t<=times[i-1])||values.length!==times.length*targets||
      !values.some((v,i)=>i>=targets&&Math.abs(v-values[i%targets])>1e-6))throw new Error('Animation does not contain compatible changing weights.');
    geometryRanges.push([times[0],times.at(-1)]);
    geometryDuration=Math.max(geometryDuration,times.at(-1)-times[0]);
    duration=Math.max(duration,geometryDuration);
  }
  if(colorChannels&&(!geometryRanges.length||Math.abs(colorDuration-geometryDuration)>.05||
    colorRanges.some(([start,end])=>geometryRanges.some(([a,b])=>Math.abs(start-a)>.05||Math.abs(end-b)>.05))))throw new Error('Color and geometry timelines differ.');
  if(colorCurve&&colorCurve.materials?.length!==colorChannels)throw new Error('Seasonal preview color track inventory differs.');
  return {clipCount:json.animations.length,duration,channels:clip.channels.length,colorChannels,
    morphTargets:json.meshes.reduce((sum,m)=>sum+m.primitives.reduce((n,p)=>n+(p.targets?.length||0),0),0)};
}

async function sourceFor(workspace, assetId) {
  const {manifest}=await workspace.load(assetId);
  if(!manifest.catalogRecordId || manifest.kind!=='model3d' || manifest.provenance?.license!=='owned') throw new Error('Select an owned catalog GLB.');
  const {bytes,version}=await workspace.readVersion(assetId,manifest.acceptedVersionId);
  if(!version.fileName.endsWith('.glb')) throw new Error('Animation requires an accepted GLB source.');
  return {manifest,bytes,version};
}

class AnimationWorkspace {
  constructor(root){this.root=path.resolve(root);this.pending=Promise.resolve();}
  enqueue(operation){const next=this.pending.then(operation);this.pending=next.catch(()=>{});return next;}
  async directory(jobId){
    if(typeof jobId!=='string'||!ID.test(jobId))throw new Error('Invalid animation candidate.');
    const root=await fs.realpath(this.root), dir=await fs.realpath(path.join(root,jobId));
    if(dir!==path.join(root,jobId))throw new Error('Invalid animation candidate path.');
    return dir;
  }
  async load(jobId){
    const dir=await this.directory(jobId), file=path.join(dir,'review.json');
    if(await fs.realpath(file)!==file)throw new Error('Invalid animation review path.');
    const job=JSON.parse(await fs.readFile(file,'utf8'));
    if(job.schema!==1 || job.jobId!==jobId)throw new Error('Invalid animation review.');
    return {job,dir};
  }
  async list(assetId){
    await fs.mkdir(this.root,{recursive:true});
    const entries=await fs.readdir(this.root,{withFileTypes:true}), jobs=[];
    for(const entry of entries){
      if(!entry.isDirectory()||!ID.test(entry.name))continue;
      const loaded=await this.load(entry.name).catch(()=>null);
      if(loaded&&(!assetId||loaded.job.assetId===assetId))jobs.push(loaded.job);
    }
    return jobs.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  generate(workspace,assetId,mode,options){return this.enqueue(()=>this.generateCandidate(workspace,assetId,mode,options));}
  async generateCandidate(workspace,assetId,mode,options){
    const config=settings(mode,options), {manifest,bytes,version}=await sourceFor(workspace,assetId);
    if(mode==='growth'){
      const early=manifest.growth?.atPlanting,mature=manifest.growth?.mature;
      if(!early||!mature||!['heightFt','spreadFt'].every(k=>Number.isFinite(early[k])&&Number.isFinite(mature[k])&&early[k]>0&&mature[k]>=early[k]))throw new Error('Growth requires catalog planting and mature dimensions.');
      config.growth={startHeightM:early.heightFt*.3048,endHeightM:mature.heightFt*.3048,startSpreadM:early.spreadFt*.3048,endSpreadM:mature.spreadFt*.3048};
    }
    if(mode==='season'&&options?.autumnColor===true)config.autumnColor=true;
    await checkResources();
    await fs.mkdir(this.root,{recursive:true});
    const jobId='animation-'+randomUUID(),dir=path.join(this.root,jobId);
    await fs.mkdir(dir,{mode:0o700});
    const source=path.join(dir,'source.glb'),candidate=path.join(dir,'animation.glb'),input=path.join(dir,'configuration.json'),receipt=path.join(dir,'engine.json');
    await fs.writeFile(source,bytes,{flag:'wx'});await fs.writeFile(input,JSON.stringify(config),{flag:'wx'});
    const geometry=['wind','growth'].includes(mode), blender=await localBlender();
    const args=[source,input,candidate,receipt];
    try{
      if(geometry)await run(require('./localRuntimes').standardPython(),[worker('animation_geometry.py'),...args],{timeout:120000,maxBuffer:1024*1024});
      else await run(blender,['-b','-t','4','--python-exit-code','7','--python',worker('animation_phenology.py'),'--',...args],{timeout:180000,maxBuffer:4*1024*1024});
    }catch(error){console.error('Animation worker failed:',error.stderr||error.message);throw new Error(workerFailure(error));}
    const output=await fs.readFile(candidate), engine=JSON.parse(await fs.readFile(receipt,'utf8')), evidence=verifyClip(output);
    if(engine.mode!==mode||(engine.sourceSha256||engine.sourceSHA256)!==hash(bytes)||(engine.outputSha256||engine.outputSHA256)!==hash(output)||
        Math.abs(evidence.duration-config.duration)>.15)throw new Error('Animation candidate provenance or duration failed verification.');
    let usdzStatus='held',usdzError='',usdzSha256=null,nativeEvidence=null;
    const usd=path.join(dir,'animation.usdz'), nativeReceipt=path.join(dir,'native.json');
    try{
      if(assertArVertexColorCompatibility(bytes))throw new Error('Native animated authored vertex-color optical parity requires separate verification.');
      await run(blender,['-b','-t','4','--python-exit-code','7','--python',worker('animation_native.py'),'--',candidate,usd,nativeReceipt],{timeout:180000,maxBuffer:4*1024*1024});
      nativeEvidence=JSON.parse(await fs.readFile(nativeReceipt,'utf8'));
      if((nativeEvidence.status==='validated'&&!evidence.colorChannels||
          nativeEvidence.status==='qa-verified'&&evidence.colorChannels&&nativeEvidence.nativeColor?.opticalPlayback==='desktop-verified'&&nativeEvidence.nativeColor?.opticalEvidence?.sourceSHA256===nativeEvidence.outputSha256)&&
          nativeEvidence.sourceSha256===hash(output)&&nativeEvidence.outputSha256===hash(await fs.readFile(usd))){
        usdzStatus=nativeEvidence.status;usdzSha256=nativeEvidence.outputSha256;
        if(usdzStatus==='qa-verified')usdzError=nativeEvidence.reason;
      }else usdzError=nativeEvidence.reason||'Native motion proof did not pass.';
    }catch(error){usdzError=String(error.stderr||error.message).slice(-1000);}
    const job={schema:1,jobId,assetId,catalogAssetId:manifest.catalogAssetId,plantName:manifest.plantName||manifest.name,identityReview:manifest.identityReview,
      sourceVersionId:version.versionId,sourceSha256:hash(bytes),mode,duration:config.duration,intensity:config.intensity,
      candidateSha256:hash(output),usdzStatus,usdzError,usdzSha256,createdAt:new Date().toISOString(),decision:null,
      evidence:{...engine,...evidence,native:nativeEvidence}};
    await fs.writeFile(path.join(dir,'review.json'),JSON.stringify(job,null,2),{flag:'wx'});
    return job;
  }
  async bound(workspace,jobId){
    const {job,dir}=await this.load(jobId),{bytes,version,manifest}=await sourceFor(workspace,job.assetId);
    if(job.sourceVersionId!==version.versionId||job.sourceSha256!==hash(bytes))throw new Error('The accepted source changed. Generate a new animation candidate.');
    const file=path.join(dir,'animation.glb');
    if(await fs.realpath(file)!==file)throw new Error('Invalid candidate path.');
    const candidate=await fs.readFile(file);
    if(hash(candidate)!==job.candidateSha256)throw new Error('Animation candidate integrity check failed.');
    job.identityReview=manifest.identityReview;
    return {job,dir,bytes:candidate};
  }
  async read(workspace,jobId){const {job,bytes}=await this.bound(workspace,jobId);return {job,bytes};}
  review(workspace,jobId,decision){return this.enqueue(()=>this.reviewCandidate(workspace,jobId,decision));}
  async reviewCandidate(workspace,jobId,decision){
    if(!['approve','reject'].includes(decision))throw new Error('Invalid animation decision.');
    const {job,dir}=await this.bound(workspace,jobId);
    if(job.decision)throw new Error('This candidate already has a decision.');
    job.decision=decision;job.reviewedAt=new Date().toISOString();
    job.decisionBinding={sourceSha256:job.sourceSha256,candidateSha256:job.candidateSha256,usdzSha256:job.usdzSha256};
    const file=path.join(dir,'review-'+randomUUID()+'.tmp');
    await fs.writeFile(file,JSON.stringify(job,null,2),{flag:'wx'});await fs.rename(file,path.join(dir,'review.json'));
    return job;
  }
  export(workspace,jobId,format,destination){return this.enqueue(()=>this.exportCandidate(workspace,jobId,format,destination));}
  async exportCandidate(workspace,jobId,format,destination){
    if(!['glb','usdz'].includes(format))throw new Error('Invalid animation export format.');
    const {job,dir,bytes}=await this.bound(workspace,jobId);
    if(job.decision!=='approve'||job.decisionBinding?.sourceSha256!==job.sourceSha256||job.decisionBinding?.candidateSha256!==job.candidateSha256)throw new Error('Approve the animation before exporting.');
    let data=bytes;
    if(format==='usdz'){
      if(!['validated','qa-verified'].includes(job.usdzStatus)||!job.usdzSha256||job.decisionBinding.usdzSha256!==job.usdzSha256)throw new Error('Animated native export is unavailable.');
      const file=path.join(dir,'animation.usdz');if(await fs.realpath(file)!==file)throw new Error('Invalid native export path.');
      data=await fs.readFile(file);
      if(hash(data)!==job.usdzSha256)throw new Error('Native animation integrity check failed.');
    }
    const folder=await fs.realpath(destination);
    const target=path.join(folder,jobId+'-'+job.mode+'.'+format);
    await fs.writeFile(target,data,{flag:'wx'});
    try {await fs.writeFile(target+'.receipt.json',JSON.stringify(job,null,2),{flag:'wx'});}
    catch(error){await fs.unlink(target);throw error;}
    return {path:target};
  }
}

module.exports={AnimationWorkspace,verifyClip};
