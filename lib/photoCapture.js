const fs = require('node:fs/promises');
const path = require('node:path');
const {spawn,execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {createHash,randomUUID} = require('node:crypto');
const execute = promisify(execFile);
const {checkResources} = require('./plantGrowth');
const MAX_PHOTO_BYTES = 40_000_000;
const MAX_TOTAL_BYTES = 2_000_000_000;
const extensions = new Set(['.jpg','.jpeg','.png','.heic','.tif','.tiff']);
const cliSource = path.join(__dirname,'plant-worker','object_capture.swift').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);

class PhotoCapture {
  constructor(root) {
    this.root = path.resolve(root);
    this.controller = null;
    this.state = {active:false,progress:0,message:''};
    this.selection = null;
    this.latest = null;
  }

  async snapshot(directory) {
    const input = await fs.realpath(directory);
    const rootStat = await fs.stat(input);
    if (!rootStat.isDirectory()) throw new Error('Choose a regular photo directory.');
    const entries = (await fs.readdir(input,{withFileTypes:true})).filter(entry=>extensions.has(path.extname(entry.name).toLowerCase()));
    if (entries.length<12 || entries.length>240) throw new Error('Select a folder containing 12 to 240 overlapping photos of the same specimen.');
    let totalBytes=0;
    const images=[];
    for (const entry of entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
      const file=path.join(input,entry.name);
      const stat=await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(file)!==file ||
          stat.size<=0 || stat.size>MAX_PHOTO_BYTES || (totalBytes+=stat.size)>MAX_TOTAL_BYTES)
        throw new Error('Object Capture images must be regular local files, under 40 MB each and 2 GB total.');
      const bytes=await fs.readFile(file);
      if (bytes.length!==stat.size) throw new Error('Photo changed during selection.');
      images.push({file:entry.name,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
    return {input,device:rootStat.dev,inode:rootStat.ino,images};
  }

  async select(directory) {
    const snapshot=await this.snapshot(directory);
    this.selection=snapshot;
    return {path:snapshot.input,count:snapshot.images.length};
  }

  async capabilities() {
    return {platform:process.platform,supportedPlatform:process.platform==='darwin' && process.arch==='arm64',
      requiresXcodeTools:true,notes:'RealityKit runtime support is checked by the local CLI before reconstruction.'};
  }

  status() { return {...this.state}; }
  async reveal(jobId) {
    if (!this.latest || jobId!==this.latest.jobId || !/^capture-[a-f0-9-]{36}$/.test(jobId)) throw new Error('No current successful Object Capture proposal.');
    const expected = this.latest.usdzPath;
    const base = await fs.realpath(this.root);
    if (path.dirname(expected)!==path.join(base,jobId)) throw new Error('Invalid Object Capture proposal path.');
    const file = await fs.realpath(expected);
    if (file!==expected || !((await fs.stat(file)).isFile())) throw new Error('Object Capture proposal unavailable.');
    return file;
  }
  cancel() { this.controller?.abort(); }

  async run(inputPath, provenance, schedule = operation => operation()) {
    if (!provenance || !['owned','authorized'].includes(provenance.rights) || provenance.sameSpecimen!==true ||
        !['appearance-only','biological-years','years-after-landscape-planting','nursery-stock-years'].includes(provenance.ageConvention) ||
        (provenance.ageConvention==='appearance-only' ? provenance.ageYears!==null : typeof provenance.ageYears!=='number' || !Number.isFinite(provenance.ageYears) || provenance.ageYears<0) ||
        typeof provenance.notes!=='string' || !provenance.notes.trim()) throw new Error('Confirm photo rights, same specimen, explicit age convention and source notes.');
    const source = {rights:provenance.rights,sameSpecimen:true,ageConvention:provenance.ageConvention,ageYears:provenance.ageYears,notes:provenance.notes.trim()};
    if (this.controller) throw new Error('An Object Capture job is already active.');
    if (!this.selection || inputPath!==this.selection.input) throw new Error('Choose the local photo folder before reconstruction.');
    if (process.platform!=='darwin' || process.arch!=='arm64') throw new Error('Object Capture requires a supported Apple Silicon Mac.');
    const selected = this.selection;
    this.controller = new AbortController();
    this.state = {active:true,progress:0,message:'Waiting for the local reconstruction slot'};
    this.latest = null;
    const signal = this.controller.signal;
    try {
      return await schedule(async()=>{
      signal.throwIfAborted();
      const queued = await this.snapshot(inputPath);
      if (JSON.stringify(queued)!==JSON.stringify(selected)) throw new Error('Selected photographs changed. Choose the folder again.');
      this.state.message = 'Preparing native Object Capture worker';
      await checkResources();
      await fs.mkdir(this.root,{recursive:true});
      const base = await fs.realpath(this.root);
      const capacity = path.join(require('node:os').homedir(),'Developer','claude-reports','_scripts','disk-avail.sh');
      const disk = await fs.statfs(base);
      let gb = disk.bavail*disk.bsize/1024**3;
      try {const result=await execute(capacity,[],{timeout:10000,maxBuffer:32768});const measured=Number(result.stdout.match(/avail_gb=(\d+)/)?.[1]);if(Number.isFinite(measured))gb=measured;} catch(error){if(error.code!=='ENOENT')throw error;}
      if(gb<100)throw new Error('Object Capture requires at least 100 GB available storage.');
      const worker = path.join(base,'worker-'+randomUUID());
      await fs.mkdir(worker,{mode:0o700});
      const executable = path.join(worker,'object-capture');
      await execute('/usr/bin/xcrun',['swiftc','-parse-as-library',cliSource,'-o',executable],{signal,timeout:120000,maxBuffer:1024*1024});
      await execute(executable,['--check'],{signal,timeout:30000});
      signal.throwIfAborted();
      await checkResources();
      const current = await this.snapshot(inputPath);
      if (JSON.stringify(current)!==JSON.stringify(selected)) throw new Error('Selected photographs changed. Choose the folder again.');
      const jobId = 'capture-'+randomUUID();
      const directory = path.join(base,jobId);
      await new Promise((resolve,reject)=>{
        const child = spawn(executable,[inputPath,directory,JSON.stringify({...source,expectedImages:selected.images})],{stdio:['ignore','pipe','pipe']});
        let timedOut = false;
        let escalation;
        const stop = () => {
          child.kill('SIGTERM');
          escalation ||= setTimeout(()=>child.kill('SIGKILL'),5000);
        };
        const deadline = setTimeout(()=>{timedOut=true;stop();},30*60*1000);
        signal.addEventListener('abort',stop,{once:true});
        if(signal.aborted)stop();
        const clean = () => {clearTimeout(deadline);clearTimeout(escalation);signal.removeEventListener('abort',stop);};
        let output = '', error = '';
        child.stdout.setEncoding('utf8').on('data',chunk=>{
          output += chunk;
          const lines = output.split('\n');
          output = lines.pop();
          for (const line of lines) {
            try {
              const event = JSON.parse(line);
              this.state.message = event.message;
              if (Number.isFinite(event.progress)) this.state.progress = event.progress;
            } catch {}
          }
        });
        child.stderr.setEncoding('utf8').on('data',chunk=>{error=(error+chunk).slice(-2000);});
        let spawnError;
        child.on('error',reason=>{spawnError=reason;});
        child.on('close',code=>{
          clean();
          if(signal.aborted)return reject(new Error('Object Capture canceled.'));
          if(timedOut)return reject(new Error('Object Capture exceeded the 30-minute reconstruction limit.'));
          if(spawnError)return reject(spawnError);
          return code===0?resolve():reject(new Error(this.state.message+' '+error));
        });
      });
      const receipt = JSON.parse(await fs.readFile(path.join(directory,'receipt.json'),'utf8'));
      const usdzPath = path.join(directory,'proposal.usdz');
      const bytes = await fs.readFile(usdzPath);
      if (receipt.sha256!==createHash('sha256').update(bytes).digest('hex')) throw new Error('Reconstructed proposal failed its integrity check.');
      signal.throwIfAborted();
      const validation = await execute('/usr/bin/usdchecker',['--arkit',usdzPath],{signal,timeout:60000,maxBuffer:1024*1024}).then(result=>({status:'verified-structure',message:result.stdout.trim()})).catch(error=>({status:'failed',message:error.stderr||error.message}));
      signal.throwIfAborted();
      const completeReceipt = {...receipt,source,validation};
      await fs.writeFile(path.join(directory,'review-receipt.json'),JSON.stringify(completeReceipt,null,2),{flag:'wx'});
      this.state = {active:false,progress:1,message:validation.status==='verified-structure'?'Local USDZ proposal ready for review':'Reconstruction completed; USDZ structural validation failed.'};
      const result = {jobId,directory,usdzPath,receipt:completeReceipt,status:validation.status==='verified-structure'?'ready':'diagnostic-only'};
      if(result.status==='ready')this.latest=result;
      return result;
      });
    } catch (error) {
      this.state.message = signal.aborted ? 'Object Capture canceled.' : error.message;
      throw error;
    } finally {
      this.controller = null;
      this.state.active = false;
    }
  }
}
module.exports = {PhotoCapture};
