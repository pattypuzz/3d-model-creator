/** Generate local, explicitly estimated growth-stage assets from an immutable GLB. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { parseGlb } = require('./plantEnhancement');
const { localBlender } = require('./plantGeometry');

const run = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const MAX_BYTES = 256 * 1024 * 1024;
const stageKeys = ['atPlanting', 'year1', 'year3', 'year5', 'year10', 'year20', 'mature'];
const forms = new Set(['upright-narrow', 'upright-oval', 'columnar', 'vase', 'rounded', 'spreading-rounded', 'broad-spreading', 'pyramidal', 'irregular', 'weeping', 'mounding', 'prostrate', 'fountain']);
const densities = new Set(['sparse', 'moderate', 'dense']);
let active = false;

function validateGrowth(growth) {
  if (!growth || typeof growth !== 'object') throw new Error('Provide the exact catalog growth projection.');
  const result = {};
  let previous = {heightFt: 0, spreadFt: 0};
  for (const key of stageKeys) {
    const node = growth[key];
    if (!node || !['heightFt', 'spreadFt'].every(field => typeof node[field] === 'number' && Number.isFinite(node[field]) && node[field] > 0 && node[field] <= 500 && node[field] >= previous[field])) {
      throw new Error(`Growth projection ${key} needs positive, finite, nondecreasing catalog height and spread in feet.`);
    }
    if (!forms.has(node.form) || !densities.has(node.canopyDensity)) throw new Error(`Unsupported catalog crown form or canopy density at ${key}.`);
    result[key] = {heightFt: node.heightFt, spreadFt: node.spreadFt, form: node.form, canopyDensity: node.canopyDensity};
    previous = node;
  }
  if (['linear', 'sigmoid', 'logarithmic'].includes(growth.curveType)) result.curveType = growth.curveType;
  if (Number.isFinite(growth.yearsToMature) && growth.yearsToMature > 0) result.yearsToMature = growth.yearsToMature;
  return result;
}

function validateSource(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) throw new Error('Growth stages require an owned GLB under 256 MB.');
  const {json} = parseGlb(bytes);
  if (json.animations?.length || json.skins?.length || json.meshes.some(mesh => mesh.weights || mesh.primitives.some(p => p.targets?.length || (p.mode !== undefined && p.mode !== 4)))) {
    throw new Error('Growth stages require static triangle geometry without morph targets or rigging.');
  }
  if (json.meshes.some(mesh=>mesh.primitives.some(primitive=>Object.keys(primitive.attributes || {}).some(name=>!['POSITION','NORMAL','TEXCOORD_0','TEXCOORD_1'].includes(name))))) throw new Error('Growth stages cannot verify additional authored vertex attributes.');
  const supported = new Set(['KHR_draco_mesh_compression','KHR_mesh_quantization','KHR_texture_transform','KHR_materials_unlit']);
  if ((json.extensionsUsed || []).some(extension=>!supported.has(extension))) throw new Error('Growth stages cannot verify unsupported model extensions.');
  if (json.images?.some(image=>!['image/png','image/jpeg'].includes(image.mimeType))) throw new Error('Growth stages cannot verify unsupported image formats.');
  return json;
}

function workerPath(name) {
  return path.join(__dirname, 'plant-worker', name).replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

async function checkResources() {
  const sample = () => os.cpus().reduce((sum, cpu) => ({idle: sum.idle + cpu.times.idle, total: sum.total + Object.values(cpu.times).reduce((a,b) => a+b,0)}), {idle:0,total:0});
  const before = sample();
  await new Promise(resolve => setTimeout(resolve, 400));
  const after = sample();
  let available = os.freemem();
  if (process.platform === 'darwin') {
    const {stdout} = await run('/usr/bin/vm_stat', [], {timeout:5000,maxBuffer:32768});
    const pageSize = Number(stdout.match(/page size of (\d+) bytes/)?.[1]);
    const pages = [...stdout.matchAll(/^Pages (?:free|inactive|speculative):\s+(\d+)\.?$/gm)].reduce((sum,match)=>sum+Number(match[1]),0);
    if (pageSize && pages) available = Math.max(available,pageSize*pages);
  }
  if ((after.idle-before.idle)/Math.max(1,after.total-before.total)<0.5 || available<16*1024**3) throw new Error('The Mac is busy. Try growth stages when CPU and memory headroom recover.');
}

async function generateGrowthStages(bytes, jobDir, growth, options = {}) {
  if (active) throw new Error('A growth-stage generation job is already active.');
  validateSource(bytes);
  const projection = validateGrowth(growth);
  const requested = options.stages ?? stageKeys;
  if (!Array.isArray(requested) || !requested.length || requested.some(key => !stageKeys.includes(key)) || new Set(requested).size !== requested.length) throw new Error('Select unique catalog growth stages.');
  const stages = stageKeys.filter(key => requested.includes(key));
  active = true;
  try {
    options.signal?.throwIfAborted();
    await checkResources();
    const disk=await fs.statfs(jobDir);
    if (disk.bavail*disk.bsize < 100*1024**3) throw new Error('Growth stage generation requires at least 100 GB available storage.');
    const blender = await localBlender();
    const parent = await fs.realpath(jobDir);
    if (!(await fs.stat(parent)).isDirectory()) throw new Error('Growth job directory is invalid.');
    const directory = path.join(parent, `growth-${randomUUID()}`);
    await fs.mkdir(directory, {mode:0o700});
    const source = path.join(directory,'source.glb');
    const config = path.join(directory,'configuration.json');
    const workerReceipt = path.join(directory,'worker-receipt.json');
    const receiptPath = path.join(directory,'receipt.json');
    await fs.writeFile(source, bytes, {flag:'wx'});
    await fs.writeFile(config, JSON.stringify({growth:projection, stages, includeUsdz:!!options.includeUsdz, includePreview:!!options.includePreview}), {flag:'wx'});
    try {
      await run(blender, ['-b','-t','4','--python-exit-code','7','--python',workerPath('growth_stages.py'),'--',source,config,directory,workerReceipt], {signal:options.signal, timeout:600000, maxBuffer:4*1024*1024});
    } catch (error) {
      const detail = await fs.readFile(workerReceipt,'utf8').then(JSON.parse).catch(()=>null);
      throw new Error(detail?.reason || String(error.stderr || error.message).slice(-1600));
    }
    const worker = JSON.parse(await fs.readFile(workerReceipt,'utf8'));
    if (!worker.verified || worker.stages.length !== stages.length) throw new Error('Growth worker did not produce a verified stage set.');
    const results = [];
    const sourceSha256 = sha256(bytes);
    for (const stage of worker.stages) {
      if (!stages.includes(stage.key) || results.some(result => result.key === stage.key)) throw new Error('Unexpected growth-stage receipt.');
      const glbPath = path.join(directory,stage.key+'.glb');
      const output = await fs.readFile(glbPath);
      validateSource(output);
      let usdzPath = null;
      let previewPath = null;
      const evidence = {...stage, sourceSha256, sourceBytes:bytes.length, candidateSha256:sha256(output), candidateBytes:output.length, estimateLabel:'Model-based visual estimate', mobileBudget:{sourceTriangleCeiling:stage.source.triangles, candidateTriangles:stage.actual.triangles, exceedsOriginalBytes:output.length>bytes.length, onDevicePerformance:'unverified'}, arStatus:'not-requested'};
      if (options.includeUsdz) {
        const candidate = path.join(directory,stage.key+'.usdz');
        try {
          const usd = await fs.readFile(candidate);
          const checked = await run('/usr/bin/usdchecker',['--arkit',candidate],{signal:options.signal,timeout:60000,maxBuffer:1024*1024});
          if (!stage.usdzPlacementVerified) throw new Error('USD stage placement does not match the generated GLB.');
          usdzPath = candidate;
          evidence.arStatus = 'verified-structure-and-bounds';
          evidence.usdzSha256 = sha256(usd);
          evidence.usdzBytes = usd.length;
          evidence.usdzValidation = checked.stdout.trim();
        } catch (error) {
          evidence.arStatus = 'failed';
          evidence.arError = String(error.stderr || error.message).slice(-1600);
        }
      }
      if (options.includePreview && stage.previewGenerated) {
        const candidate = path.join(directory,stage.key+'.png');
        const preview = await fs.readFile(candidate);
        if (preview.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
          previewPath = candidate;
          evidence.previewSha256 = sha256(preview);
          evidence.previewBytes = preview.length;
        }
      }
      results.push({key:stage.key,glbPath,usdzPath,previewPath,evidence});
    }
    const evidence = {schema:1,createdAt:new Date().toISOString(),catalogRecordId:typeof options.catalogRecordId==='string'?options.catalogRecordId:null,sourceSha256,sourceBytes:bytes.length,source:worker.source,growth:projection,stageLabel:'Model-based visual estimate, not measured age-specific geometry',stages:results.map(result=>result.evidence)};
    await fs.writeFile(receiptPath,JSON.stringify(evidence,null,2),{flag:'wx'});
    return {directory,stages:results,receiptPath,evidence};
  } finally { active = false; }
}

module.exports = {generateGrowthStages,validateGrowth};
