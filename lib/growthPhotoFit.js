/** Standalone local, source-allowlisted MLX crown-fit proposals. */
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash,randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {checkResources} = require('./plantGrowth');
const {localBlender} = require('./plantGeometry');

const execute = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const assetId = 'eastern-red-maple:model:1';
const sourceName = 'Maple_Red_Maple_Tree.glb';
const sourceHash = '6f443cf6088c278256f117dcd87ab27b55164f27d5fcf90df10f3ae1da5316bb';
const renderHash = 'a9bd2d9b52d14adf514893f8b0f3f7dde7f1c7133d5f17a0dc2255317b17819b';
const knownMaskHash = '2e6b6b0f910ecd6989ce1487d4cf35d1772a17a6acccf0e50d20a68e26cc0e36';
const artifactLimits = {
  'fitted.glb':32*1024*1024,'fitted.usdz':64*1024*1024,'fitted.png':16*1024*1024,
  'source-alternate.png':16*1024*1024,'fitted-alternate.png':16*1024*1024,
};
const inputLimits = {
  'source.glb': 32*1024*1024,
  'prior-source.png': 16*1024*1024,
  'maple-mask-profile.json': 128*1024,
  'vision-mask.png': 16*1024*1024,
};
const workerPath = name => path.join(__dirname,'..','scripts','growth-photo-fit',name)
  .replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);

async function localMLXPython() {
  const known = path.join(os.homedir(),'Developer','_out','2026-12-28-advanced-plant-reconstruction','mlx-spatial','.venv','bin','python');
  const candidates = process.env.ISCAPE_MLX_PYTHON ? [process.env.ISCAPE_MLX_PYTHON] : [known];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      await fs.access(candidate,constants.X_OK);
      return candidate;
    } catch { /* The operator must provide a usable local interpreter. */ }
  }
  throw new Error('Set ISCAPE_MLX_PYTHON to an existing isolated MLX Python executable with Pillow and NumPy. No runtime is installed automatically.');
}

async function readBounded(file,maxBytes) {
  const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || stat.size<=0 || stat.size>maxBytes) throw new Error('Invalid or oversized photo-fit file.');
    const bytes=await handle.readFile();
    if (bytes.length<=0 || bytes.length>maxBytes) throw new Error('Invalid or oversized photo-fit file.');
    return bytes;
  } finally {await handle.close();}
}

async function checkDisk(directory) {
  const disk=await fs.statfs(directory);
  let availableGB=disk.bavail*disk.bsize/1024**3;
  const capacity=path.join(os.homedir(),'Developer','claude-reports','_scripts','disk-avail.sh');
  try {
    const {stdout}=await execute(capacity,[],{timeout:10000,maxBuffer:32768});
    const measured=Number(stdout.match(/avail_gb=(\d+)/)?.[1]);
    if (Number.isFinite(measured)) availableGB=measured;
  } catch(error) {if(error.code!=='ENOENT') throw error;}
  if (availableGB<100) throw new Error('Photo fit requires at least 100 GB available storage.');
}

async function readInputs(directory) {
  const values = {};
  for (const [name,maxBytes] of Object.entries(inputLimits)) {
    const file = path.join(directory,name);
    values[name] = await readBounded(file,maxBytes);
  }
  if (hash(values['source.glb']) !== sourceHash || hash(values['prior-source.png']) !== renderHash)
    throw new Error('Photo fitting currently supports only the exact tested normalized red-maple asset and source render.');
  return values;
}

function inputHashes(values) {
  return Object.fromEntries(Object.entries(values).map(([name,bytes])=>[name,hash(bytes)]));
}

async function readJson(file) {
  return JSON.parse((await readBounded(file,2*1024*1024)).toString('utf8'));
}

class GrowthPhotoFit {
  constructor(root) {
    this.root = path.resolve(root);
    this.selection = null;
    this.latest = null;
    this.controller = null;
    this.state = {active:false,progress:0,message:''};
  }

  async select(directory) {
    const selected = await fs.realpath(directory);
    if (!(await fs.stat(selected)).isDirectory()) throw new Error('Choose the local photo-fit benchmark folder.');
    const hashes = inputHashes(await readInputs(selected));
    this.selection = {path:selected,hashes};
    const referenceSha256 = hashes['vision-mask.png'];
    return {path:selected,referenceSha256,sourceSha256:sourceHash,sourceName,catalogAssetId:assetId,
      knownReference: referenceSha256 === knownMaskHash};
  }

  async capabilities() {
    const supportedPlatform = process.platform==='darwin' && process.arch==='arm64';
    let pythonAvailable=false, blenderAvailable=false;
    try {await localMLXPython();pythonAvailable=true;} catch {}
    try {await localBlender();blenderAvailable=true;} catch {}
    return {available:supportedPlatform&&pythonAvailable&&blenderAvailable,supportedPlatform,pythonAvailable,blenderAvailable,
      notes:'Standalone exact-source crown-fit proposal; actual runtime and resource support are checked during execution.'};
  }

  status() {return {...this.state};}
  cancel() {this.controller?.abort();}

  async reveal(jobId) {
    if (!this.latest || jobId!==this.latest.jobId || !/^fit-[a-f0-9-]{36}$/.test(jobId))
      throw new Error('No current successful local photo-fit proposal.');
    const expected = this.latest.glbPath;
    const base = await fs.realpath(this.root);
    if (path.dirname(expected)!==path.join(base,jobId) || await fs.realpath(expected)!==expected ||
        hash(await readBounded(expected,artifactLimits['fitted.glb']))!==this.latest.receipt.candidateSHA256)
      throw new Error('Photo-fit proposal failed its integrity check.');
    return expected;
  }

  async preview(jobId) {
    if (!this.latest || jobId!==this.latest.jobId || !/^fit-[a-f0-9-]{36}$/.test(jobId))
      throw new Error('No current successful local photo-fit proposal.');
    const base=await fs.realpath(this.root);
    const directory=path.join(base,jobId);
    if (await fs.realpath(directory)!==directory || directory!==this.latest.directory)
      throw new Error('Invalid local photo-fit proposal path.');
    const files=['prior-source.png','fitted.png'];
    const expected=[this.latest.receipt.input.inputSHA256['prior-source.png'],
      this.latest.receipt.deformation.outputs['fitted.png']];
    const images=await Promise.all(files.map(async(name,index)=>{
      const file=path.join(directory,name);
      if (await fs.realpath(file)!==file) throw new Error('Invalid local photo-fit preview path.');
      const bytes=await readBounded(file,16*1024*1024);
      if (hash(bytes)!==expected[index]) throw new Error('Local photo-fit preview failed its integrity check.');
      return bytes;
    }));
    return {before:images[0],after:images[1],mimeType:'image/png'};
  }

  async run(inputPath, provenance, schedule=operation=>operation()) {
    if (this.controller) throw new Error('A photo-fit proposal is already running.');
    if (!this.selection || inputPath!==this.selection.path) throw new Error('Choose the local benchmark folder before fitting.');
    if (!provenance || !['owned','authorized','public-domain','creative-commons'].includes(provenance.rights) ||
        typeof provenance.notes!=='string' || !provenance.notes.trim() || provenance.notes.length>10000 ||
        typeof provenance.referenceSha256!=='string' || !/^[0-9a-f]{64}$/i.test(provenance.referenceSha256) ||
        provenance.referenceSha256.toLowerCase()!==this.selection.hashes['vision-mask.png'])
      throw new Error('Confirm source rights, source notes, and the expected reference mask SHA-256.');
    if (process.platform!=='darwin' || process.arch!=='arm64') throw new Error('Local MLX fitting requires an Apple Silicon Mac.');
    const selection = this.selection;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.state = {active:true,progress:0,message:'Waiting to check local MLX and source geometry'};
    try {
      return await schedule(async()=>{
        signal.throwIfAborted();
        this.state={active:true,progress:0,message:'Checking local MLX and source geometry'};
        const values = await readInputs(selection.path);
        const hashes = inputHashes(values);
        if (Object.keys(hashes).some(name=>hashes[name]!==selection.hashes[name]))
          throw new Error('The selected input files changed; choose the folder again.');
        await checkResources();
        const python = await localMLXPython();
        const blender = await localBlender();
        await fs.mkdir(this.root,{recursive:true});
        const base = await fs.realpath(this.root);
        await checkDisk(base);
        signal.throwIfAborted();
        const jobId = 'fit-'+randomUUID();
        const directory = path.join(base,jobId);
        // Snapshot checked input bytes into private app storage before the CLI reads
        // them, so a changing external benchmark folder cannot race the fit.
        const input = path.join(base,'input-'+randomUUID());
        await fs.mkdir(input,{mode:0o700});
        await Promise.all(Object.entries(values).map(([name,bytes])=>fs.writeFile(path.join(input,name),bytes,{flag:'wx',mode:0o600})));
        const options = {signal,timeout:120000,maxBuffer:2*1024*1024,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}};
        this.state = {active:true,progress:.2,message:'Fitting the measured crown silhouette with MLX'};
        await execute(python,[workerPath('fit.py'),'--source-glb',path.join(input,'source.glb'),
          '--source-render',path.join(input,'prior-source.png'),'--profile',path.join(input,'maple-mask-profile.json'),
          '--reference-mask',path.join(input,'vision-mask.png'),'--reference-sha256',provenance.referenceSha256.toLowerCase(),
          '--out',directory],options);
        signal.throwIfAborted();
        await checkResources();
        this.state = {active:true,progress:.5,message:'Applying the fitted envelope to source geometry'};
        await execute(blender,['-b','-t','3','--python-exit-code','7','--python',workerPath('deform.py'),'--',directory],options);
        signal.throwIfAborted();
        const glbPath = path.join(directory,'fitted.glb');
        const usdzPath = path.join(directory,'fitted.usdz');
        const artifactHashes=Object.fromEntries(await Promise.all(Object.entries(artifactLimits).map(async([name,limit])=>[name,hash(await readBounded(path.join(directory,name),limit))])));
        this.state = {active:true,progress:.8,message:'Verifying geometry, native USDZ and realized silhouette'};
        const validation = await execute('/usr/bin/usdchecker',['--arkit',usdzPath],options);
        if (!/Success!/.test(validation.stdout)) throw new Error('Native ARKit structure checker did not confirm success.');
        await fs.writeFile(path.join(directory,'fitted.usdchecker.log'),validation.stdout+validation.stderr,{flag:'wx'});
        await execute(python,[workerPath('measure.py'),directory],options);
        const [prepared,fit,deformation,measured] = await Promise.all(['input-receipt.json','fit.json','deform-receipt.json','actual-profile.json']
          .map(name=>readJson(path.join(directory,name))));
        if (prepared.catalogAssetId!==assetId || deformation.catalogAssetId!==assetId ||
            Object.keys(hashes).some(name=>prepared.inputSHA256?.[name]!==hashes[name]) ||
            fit.sourceGLBSHA256!==sourceHash || fit.actualVisionMaskSHA256!==hashes['vision-mask.png'] ||
            deformation.sourceSHA256!==sourceHash || deformation.candidateSHA256!==artifactHashes['fitted.glb'] ||
            Object.keys(artifactHashes).some(name=>deformation.outputs?.[name]!==artifactHashes[name]) ||
            deformation.original?.triangles!==deformation.actual?.triangles || measured.fittedGLBTriangles!==deformation.actual?.triangles)
          throw new Error('Photo-fit proposal failed its source or artifact verification.');
        signal.throwIfAborted();
        const receipt = {schema:1,catalogAssetId:assetId,candidateSHA256:deformation.candidateSHA256,
          source:{rights:provenance.rights,notes:provenance.notes.trim(),referenceSha256:hashes['vision-mask.png']},
          method:'Standalone local source-constrained silhouette-fit proposal; not a normal growth stage or catalog mutation.',
          input:prepared,fit,deformation,measured,validation:{status:'verified-structure',message:validation.stdout.trim()}};
        await fs.writeFile(path.join(directory,'review-receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
        this.latest={jobId,directory,glbPath,usdzPath,receipt};
        this.state={active:false,progress:1,message:'Local crown-fit proposal ready for review'};
        return this.latest;
      });
    } catch(error) {
      this.state.message=signal.aborted?'Photo fitting canceled.':String(error.stderr||error.message).slice(-1800);
      throw new Error(this.state.message);
    } finally {
      this.controller=null;
      this.state.active=false;
    }
  }
}

module.exports={GrowthPhotoFit};
