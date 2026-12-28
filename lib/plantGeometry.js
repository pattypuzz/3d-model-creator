/** Conservative Blender topology cleanup, with a second import verification before returning a candidate. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { parseGlb } = require('./plantEnhancement');
const run = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const MAX_BYTES = 256 * 1024 * 1024;
let active = false;

async function localBlender() {
  const candidates = [process.env.ISCAPE_PLANT_BLENDER, '/Applications/Blender.app/Contents/MacOS/Blender', '/opt/homebrew/bin/blender', '/usr/local/bin/blender', path.join(os.homedir(), 'Developer', '_tools', 'Blender.app', 'Contents', 'MacOS', 'Blender')].filter(Boolean);
  for (const candidate of candidates) {
    try { await fs.access(candidate, require('node:fs').constants.X_OK); return candidate; }
    catch { /* Continue with the next configured local executable. */ }
  }
  throw new Error('Local Blender is required for geometry repair.');
}

async function checkResources() {
  const sample = () => os.cpus().reduce((sum,cpu) => ({ idle:sum.idle+cpu.times.idle, total:sum.total+Object.values(cpu.times).reduce((a,b)=>a+b,0) }), {idle:0,total:0});
  const start = sample(); await new Promise(resolve=>setTimeout(resolve,350)); const end = sample();
  if ((end.idle-start.idle)/Math.max(1,end.total-start.total)<0.5 || os.freemem()<16*1024**3) throw new Error('The Mac is busy. Try geometry repair when CPU and memory headroom recover.');
}

function validateSource(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length>MAX_BYTES) throw new Error('Geometry repair requires a GLB under 256 MB.');
  const {json} = parseGlb(bytes);
  if (json.animations?.length || json.skins?.length || json.meshes.some(mesh=>mesh.weights || mesh.primitives.some(primitive=>primitive.targets?.length || (primitive.mode!==undefined && primitive.mode!==4)))) throw new Error('Geometry repair supports static triangle meshes without animation, skinning, or morph targets.');
  if (json.meshes.some(mesh=>mesh.primitives.some(primitive=>Object.keys(primitive.attributes || {}).some(name=>!['POSITION','NORMAL','TEXCOORD_0','TEXCOORD_1'].includes(name))))) throw new Error('Geometry repair cannot verify additional vertex attributes such as authored tangents or vertex colors.');
  const supported = new Set(['KHR_draco_mesh_compression','KHR_mesh_quantization','KHR_texture_transform','KHR_materials_unlit']);
  if ((json.extensionsUsed || []).some(extension=>!supported.has(extension))) throw new Error('Geometry repair cannot verify the model’s extension data.');
  if (json.images?.some(image=>!['image/png','image/jpeg'].includes(image.mimeType))) throw new Error('Geometry repair cannot verify unsupported texture formats.');
  return json;
}

async function repairGeometry(bytes, jobDir, options={}) {
  if (active) throw new Error('Another local geometry repair is active.');
  validateSource(bytes);
  active = true;
  try {
    await checkResources();
    const blender=await localBlender();
    const parent=await fs.realpath(jobDir);
    if (!(await fs.stat(parent)).isDirectory()) throw new Error('Geometry job directory is invalid.');
    const directory=path.join(parent,`geometry-${randomUUID()}`);
    await fs.mkdir(directory,{mode:0o700});
    const source=path.join(directory,'source.glb'),candidate=path.join(directory,'candidate.glb'),receipt=path.join(directory,'receipt.json');
    const worker=path.join(__dirname,'plant-worker','repair_geometry.py').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
    await fs.writeFile(source,bytes,{flag:'wx'});
    try {
      await run(blender,['-b','-t','4','--python-exit-code','7','--python',worker,'--',source,candidate,receipt],{signal:options.signal,timeout:180000,maxBuffer:2*1024*1024});
    } catch (error) {
      const detail=await fs.readFile(receipt,'utf8').then(JSON.parse).catch(()=>null);
      throw new Error(detail?.reason || `Geometry repair could not be verified. ${String(error.stderr || error.message || '').slice(-1500)}`);
    }
    const evidence=JSON.parse(await fs.readFile(receipt,'utf8'));
    const fileInfo=await fs.stat(candidate);
    if (!evidence.verified || !fileInfo.isFile() || fileInfo.size>MAX_BYTES) throw new Error('Geometry candidate failed verification or exceeded size limits.');
    const output=await fs.readFile(candidate);
    validateSource(output);
    return {output,evidence:{...evidence,sourceSha256:hash(bytes),candidateSha256:hash(output),sourceBytes:bytes.length,candidateBytes:output.length}};
  } finally { active=false; }
}
module.exports={repairGeometry,localBlender};
