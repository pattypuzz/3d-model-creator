/** Generate local, explicitly estimated growth-stage assets from an immutable GLB. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { parseGlb } = require('./plantEnhancement');
const { localBlender } = require('./plantGeometry');
const { verifiesMaplePbrSource } = require('./mapleGrowthSource');

const run = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// Profiles were calibrated on these exact owned catalog mesh bytes, never on names alone.
const componentProfiles = {
  '2effb24490d6768234e9dd64a7a6f96d789dcaf4ab4148b6e202111d2fa4f06d':'hydrangea',
  'e2fe6ef12236abe4d4f671cfba0c5c7746195b6b87c3c78e86c921faf58c40df':'lavender',
  '8755dfdec8986bb3bd6365c2ed637c05a43b87a9bc7972154c0e4202f0e0ff6c':'silver-bush-lupine',
  '420da1ca8cf92571992507a4954952643ac852a152f1fa11a6403fe55fc80c71':'douglas-iris',
  '73ee708e2e2294d69b9b421f2fccff59c92c6f57e75e9725e4f0762099110121':'pineapple-guava',
  'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664':'japanese-laceleaf-maple',
  '25f42918032947fd8c1a847daed6d1fd9a859dede65baab81c591b56c40668e9':'siberian-iris',
};
const componentProfileForHash = hash => Object.hasOwn(componentProfiles,hash) ? componentProfiles[hash] : null;
function seedGrownIrisEligible(asset, sourceSha256) {
  return asset?.catalogRecordId === 'douglas-iris' &&
    String(asset.botanicalName ?? '').trim().toLowerCase() === 'iris douglasiana' &&
    !String(asset.cultivar ?? '').trim() && componentProfileForHash(sourceSha256) === 'douglas-iris';
}

const matchedFoliageProfiles = new Set(['hydrangea','lavender','siberian-iris','pineapple-guava','douglas-iris','silver-bush-lupine']);
const MAX_BYTES = 256 * 1024 * 1024;
const stageKeys = ['atPlanting', 'year1', 'year3', 'year5', 'year10', 'year20', 'mature'];
const forms = new Set(['upright-narrow', 'upright-oval', 'columnar', 'vase', 'rounded', 'spreading-rounded', 'broad-spreading', 'pyramidal', 'irregular', 'weeping', 'mounding', 'prostrate', 'fountain']);
const densities = new Set(['sparse', 'moderate', 'dense']);
let active = false;

const geometryViews = ['front','side','top'];
const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1;
const near = (a,b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= 1e-9*Math.max(1,Math.abs(b));
const mean = values => values.reduce((total,value)=>total+value,0)/values.length;
function validVisualGeometryMetrics(metric, sourceHash, candidateHash, previous, actual) {
  if (!metric || metric.version!=='geometry-silhouette-v1' ||
      !/^[a-f0-9]{64}$/.test(sourceHash || '') || !/^[a-f0-9]{64}$/.test(candidateHash || '') ||
      metric.sourceSha256!==sourceHash || metric.candidateSha256!==candidateHash || metric.gridSize!==64 ||
      typeof metric.limitation!=='string' || !metric.limitation.includes('Geometry only') ||
      !Number.isFinite(metric.normalized?.scaleM) || metric.normalized.scaleM<=0) return false;
  const {views, scaleM,meanCoverage,meanPorosity}=metric.normalized;
  if (actual && !near(scaleM,Math.max(actual.heightM,actual.spreadM))) return false;
  if (!geometryViews.every(name=>{
    const view=views?.[name];
    return view && Number.isInteger(view.occupiedPixels) && view.occupiedPixels>=0 && view.occupiedPixels<=4096 &&
      near(view.coverage,view.occupiedPixels/4096) && near(view.projectedAreaM2,view.coverage*scaleM**2) &&
      (view.occupiedPixels ? fraction(view.porosity) : view.porosity===null);
  })) return false;
  const coverage=geometryViews.map(name=>views[name].coverage);
  const porosity=geometryViews.map(name=>views[name].porosity).filter(value=>value!==null);
  if (!near(meanCoverage,mean(coverage)) || (porosity.length ? !near(meanPorosity,mean(porosity)) : meanPorosity!==null)) return false;
  const comparison=metric.comparison;
  if (!previous) return comparison===null;
  if (!comparison || comparison.previousStage!==previous.key ||
      comparison.previousCandidateSha256!==previous.candidateSha256) return false;
  const prior=previous.visualGeometryMetrics?.normalized?.views;
  if (!prior || !geometryViews.every(name=>{
    const view=comparison.views?.[name];
    const bothEmpty=prior[name]?.occupiedPixels===0 && views[name].occupiedPixels===0;
    if (!view || !prior[name]) return false;
    const sum=prior[name].occupiedPixels+views[name].occupiedPixels;
    const intersection=bothEmpty ? 0 : view.iou*sum/(1+view.iou);
    const feasible=near(intersection,Math.round(intersection)) &&
      intersection<=Math.min(prior[name].occupiedPixels,views[name].occupiedPixels)+1e-9 &&
      sum-intersection<=4096+1e-9;
    return feasible && (bothEmpty ? view.iou===null : fraction(view.iou)) &&
      near(view.coverageDelta,views[name].coverage-prior[name].coverage) &&
      near(view.projectedAreaDeltaM2,views[name].projectedAreaM2-prior[name].projectedAreaM2);
  })) return false;
  const ious=geometryViews.map(name=>comparison.views[name].iou).filter(value=>value!==null);
  return ious.length
    ? near(comparison.minIoU,Math.min(...ious)) && near(comparison.meanIoU,mean(ious)) && near(comparison.maxIoU,Math.max(...ious))
    : [comparison.minIoU,comparison.meanIoU,comparison.maxIoU].every(value=>value===null);
}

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
  // Catalog crown-form descriptor only; geometry is driven by the stage targets.
  if (typeof growth.aspectRatioShift === 'string' && growth.aspectRatioShift.trim()) result.aspectRatioShift = growth.aspectRatioShift;
  return result;
}

const IRIS_SEED_SOURCE = 'https://plants.sc.egov.usda.gov/DocumentLibrary/plantguide/pdf/pg_irdo.pdf#page=2';

function seedGrownIrisProjection(catalogProjection) {
  // The guide describes May seedling stock usually 3–6 in or taller, with
  // no crown width. Choose the six-inch end of that typical range, constrained
  // to the next catalog stage; preserve the estimated aspect ratio for width.
  const heightFt = Math.min(0.5, catalogProjection.year1.heightFt);
  if (heightFt < 0.25) throw new Error('The catalog Year 1 height cannot support the documented seedling planting-size scenario.');
  const planting = catalogProjection.atPlanting;
  const spreadFt = Math.min(catalogProjection.year1.spreadFt, planting.spreadFt * heightFt / planting.heightFt);
  return {...catalogProjection, atPlanting:{...planting,heightFt,spreadFt}};
}

function growthAgeEvidence(projection, key) {
  const target = projection[key], mature = projection.mature;
  return {
    scientificAgeStatus: 'unverified',
    matureEnvelopeRepeated: key !== 'mature' && ['heightFt','spreadFt','form','canopyDensity'].every(field=>target[field]===mature[field]),
  };
}

function validateSource(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) throw new Error('Growth stages require an owned GLB under 256 MB.');
  const {json} = parseGlb(bytes);
  if (json.animations?.length || json.skins?.length || json.meshes.some(mesh => mesh.weights || mesh.primitives.some(p => p.targets?.length || (p.mode !== undefined && p.mode !== 4)))) {
    throw new Error('Growth stages require static triangle geometry without morph targets or rigging.');
  }
  if (json.meshes.some(mesh=>mesh.primitives.some(primitive=>Object.keys(primitive.attributes || {}).some(name=>!['POSITION','NORMAL','TEXCOORD_0','TEXCOORD_1','COLOR_0','COLOR_1'].includes(name))))) throw new Error('Growth stages cannot verify additional authored vertex attributes.');
  const supported = new Set(['KHR_draco_mesh_compression','KHR_mesh_quantization','KHR_texture_transform','KHR_materials_unlit','KHR_materials_specular','KHR_materials_ior']);
  if ((json.extensionsUsed || []).some(extension=>!supported.has(extension))) throw new Error('Growth stages cannot verify unsupported model extensions.');
  for (const material of json.materials || []) {
    const spec=material.extensions?.KHR_materials_specular;
    if (spec && Object.keys(spec).some(key=>!['specularFactor','specularColorFactor'].includes(key))) throw new Error('Growth cannot verify specular texture extensions.');
  }
  if (json.images?.some(image=>!['image/png','image/jpeg'].includes(image.mimeType))) throw new Error('Growth stages cannot verify unsupported image formats.');
  if (hasVertexColors(json)) {
    const primitive = json.meshes[0]?.primitives[0];
    const node = json.nodes?.[0];
    if (json.meshes.length !== 1 || json.meshes[0].primitives.length !== 1 ||
        json.nodes?.length !== 1 || node.mesh !== 0 || node.children?.length || node.matrix ||
        node.scale?.some(value => value !== 1) || json.scenes?.length !== 1 ||
        json.scenes[0].nodes?.length !== 1 || json.scenes[0].nodes[0] !== 0 ||
        json.extensionsUsed?.some(extension => ['KHR_draco_mesh_compression','KHR_mesh_quantization'].includes(extension))) {
      throw new Error('Vertex-colored growth requires one uncompressed static primitive and a rigid root node.');
    }
    if (json.accessors.some(accessor => accessor.sparse)) throw new Error('Vertex-colored growth cannot verify sparse accessors.');
    for (const name of ['POSITION','NORMAL']) {
      const accessor = json.accessors?.[primitive.attributes[name]];
      const view = json.bufferViews?.[accessor?.bufferView];
      if (!accessor || accessor.componentType !== 5126 || accessor.type !== 'VEC3' || accessor.sparse || accessor.normalized ||
          !view || view.buffer !== 0 || view.byteStride || accessor.byteOffset ||
          !Number.isSafeInteger(accessor.count) || accessor.count < 1 ||
          !Number.isSafeInteger(view.byteOffset ?? 0) || (view.byteOffset ?? 0) < 0 ||
          (view.byteOffset ?? 0) + view.byteLength > json.buffers[0].byteLength ||
          view.byteLength !== accessor.count * 12) {
        throw new Error('Vertex-colored growth requires independent packed float POSITION and NORMAL accessors.');
      }
      const start = view.byteOffset ?? 0;
      if (json.bufferViews.some((other, index) => index !== accessor.bufferView &&
          start < (other.byteOffset ?? 0) + other.byteLength && (other.byteOffset ?? 0) < start + view.byteLength) ||
          json.accessors.some((other, index) => index !== primitive.attributes[name] && other.bufferView === accessor.bufferView) ||
          Object.entries(primitive.attributes).some(([attribute,index]) => attribute !== name && index === primitive.attributes[name]) ||
          primitive.indices === primitive.attributes[name] || json.images?.some(image => image.bufferView === accessor.bufferView)) {
        throw new Error('Vertex-colored growth cannot rewrite a shared geometry buffer range.');
      }
    }
    const count = json.accessors[primitive.attributes.POSITION].count;
    if ('COLOR_1' in primitive.attributes && !('COLOR_0' in primitive.attributes)) throw new Error('Vertex-colored growth requires COLOR_0 before COLOR_1.');
    const {remaining}=parseGlb(bytes);
    const geometryNames=['POSITION','NORMAL','TEXCOORD_0','TEXCOORD_1'];
    for (const name of geometryNames) {
      if (!(name in primitive.attributes)) continue;
      const a=json.accessors[primitive.attributes[name]], v=json.bufferViews[a?.bufferView];
      const components=name.startsWith('TEXCOORD')?2:3;
      const width={5121:1,5123:2,5126:4}[a?.componentType];
      const row=width*components, stride=v?.byteStride??row, offset=a?.byteOffset??0, start=v?.byteOffset??0;
      if (!a||!v||v.buffer!==0||a.count!==count||a.type!==`VEC${components}`||!width||
          (width===4?a.normalized===true:a.normalized!==true)||![stride,offset,start,v.byteLength].every(Number.isSafeInteger)||
          stride<row||stride%width||offset<0||start<0||offset%width||start%width||offset+(count-1)*stride+row>v.byteLength||start+v.byteLength>json.buffers[0].byteLength||start+v.byteLength+8>remaining.length)
        throw new Error('Invalid vertex-colored geometry accessor.');
      if(width===4) for(let i=0;i<count;i++) for(let c=0;c<components;c++)
        if(!Number.isFinite(remaining.readFloatLE(8+start+offset+i*stride+c*4)))throw new Error('Vertex-colored geometry contains nonfinite values.');
    }
    const ia=json.accessors[primitive.indices], iv=json.bufferViews[ia?.bufferView];
    const corners=ia?.count??count;
    if(!Number.isSafeInteger(corners)||corners<3||corners>3000000||corners%3)throw new Error('Invalid vertex-colored triangle corner count.');
    if(primitive.indices!==undefined){
      const width={5121:1,5123:2,5125:4}[ia?.componentType], offset=ia?.byteOffset??0,start=iv?.byteOffset??0;
      if(!ia||!iv||iv.buffer!==0||ia.type!=='SCALAR'||ia.normalized||!width||iv.byteStride||![offset,start,iv.byteLength].every(Number.isSafeInteger)||offset<0||start<0||offset%width||start%width||offset+corners*width>iv.byteLength||start+iv.byteLength>json.buffers[0].byteLength||8+start+iv.byteLength>remaining.length)throw new Error('Invalid vertex-colored index accessor.');
      for(let i=0;i<corners;i++)if(remaining.readUIntLE(8+start+offset+i*width,width)>=count)throw new Error('Vertex-colored index is out of range.');
    }

    if (json.accessors[primitive.attributes.NORMAL].count !== count) throw new Error('Vertex-colored growth requires matching geometry accessor counts.');
    for (const name of ['COLOR_0','COLOR_1']) {
      if (!(name in primitive.attributes)) continue;
      const accessor = json.accessors?.[primitive.attributes[name]];
      const view = json.bufferViews?.[accessor?.bufferView];
      if (!accessor || !view || accessor.count !== count || !['VEC3','VEC4'].includes(accessor.type) ||
          (accessor.componentType === 5126 ? accessor.normalized === true : !([5121,5123].includes(accessor.componentType) && accessor.normalized === true))) {
        throw new Error('Cannot verify authored vertex color accessor.');
      }
      const width = {5121:1,5123:2,5126:4}[accessor.componentType];
      const row = width * (accessor.type === 'VEC3' ? 3 : 4);
      const stride = view.byteStride ?? row;
      const offset = accessor.byteOffset ?? 0;
      const viewOffset = view.byteOffset ?? 0;
      if (view.buffer !== 0 || ![stride,offset,viewOffset,view.byteLength].every(Number.isSafeInteger) ||
          stride < row || stride % width || offset < 0 || offset % width || viewOffset < 0 ||
          viewOffset + view.byteLength > json.buffers[0].byteLength ||
          offset + (count-1)*stride + row > view.byteLength) {
        throw new Error('Cannot verify authored vertex color buffer range.');
      }
    }
  }
  return json;
}

function hasVertexColors(json) {
  return json.meshes.some(mesh => mesh.primitives.some(primitive => Object.keys(primitive.attributes || {}).some(name => name.startsWith('COLOR_'))));
}

function vertexColorsAreNeutral(bytes, json, channel = null) {
  if (!hasVertexColors(json)) return false;
  const {remaining} = parseGlb(bytes);
  for (const [name, index] of Object.entries(json.meshes[0].primitives[0].attributes)) {
    if (!name.startsWith('COLOR_') || (channel && name !== channel)) continue;
    const accessor = json.accessors[index];
    const view = json.bufferViews[accessor.bufferView];
    const components = accessor.type === 'VEC3' ? 3 : 4;
    const width = {5121:1,5123:2,5126:4}[accessor.componentType];
    const stride = view.byteStride ?? components*width;
    const offset = 8 + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(stride) ||
        stride < components*width || offset < 8 ||
        offset+(accessor.count-1)*stride+components*width > remaining.length ||
        (accessor.byteOffset ?? 0)+(accessor.count-1)*stride+components*width > view.byteLength) return false;
    for (let vertex=0; vertex<accessor.count; vertex++) {
      for (let component=0; component<components; component++) {
        const at = offset+vertex*stride+component*width;
        const value = width === 1 ? remaining.readUInt8(at) : width === 2 ? remaining.readUInt16LE(at) : remaining.readFloatLE(at);
        if (value !== (width === 1 ? 255 : width === 2 ? 65535 : 1)) return false;
      }
    }
  }
  return true;
}

function assertArVertexColorCompatibility(bytes) {
  const {json} = parseGlb(bytes);
  if (!hasVertexColors(json)) return false;
  validateSource(bytes);
  if (!vertexColorsAreNeutral(bytes,json,'COLOR_0')) throw new Error('USDZ vertex color parity is unverified for primary material modulation; native export requires a separately validated conversion.');
  return true;
}

function assertVertexColorPreservation(sourceBytes, outputBytes) {
  const source = parseGlb(sourceBytes);
  const output = parseGlb(outputBytes);
  if (!hasVertexColors(source.json)) return;
  const allowed = ['POSITION','NORMAL'].map(name => source.json.meshes[0].primitives[0].attributes[name]);
  // Only geometric accessor bounds and their exclusive byte ranges may change.
  const expected = structuredClone(source.json);
  for (const index of allowed) {
    for (const key of ['min','max']) {
      if (expected.accessors[index][key] !== undefined) expected.accessors[index][key] = output.json.accessors[index][key];
    }
  }
  if (!require('node:util').isDeepStrictEqual(expected, output.json)) throw new Error('Vertex color growth changed authored topology or metadata.');
  const masked = Buffer.from(output.remaining);
  for (const index of allowed) {
    const view = source.json.bufferViews[source.json.accessors[index].bufferView];
    const start = 8 + (view.byteOffset || 0);
    source.remaining.copy(masked, start, start, start + view.byteLength);
  }
  if (!masked.equals(source.remaining)) throw new Error('Vertex color growth changed authored non-geometric bytes.');
}

function assertMaterialScalars(source, output) {
  for (const material of source.materials || []) {
    const spec=material.extensions?.KHR_materials_specular;
    const ior=material.extensions?.KHR_materials_ior;
    if (!spec && !ior) continue;
    const matching=(output.materials || []).filter(item=>item.name===material.name);
    const uniqueSource=material.name&&(source.materials || []).filter(item=>item.name===material.name).length===1;
    const result=uniqueSource&&matching.length===1?matching[0]:null;
    if (!result) throw new Error('Growth lost a source material with authored optical properties.');
    const actualSpec=result.extensions?.KHR_materials_specular;
    const actualIor=result.extensions?.KHR_materials_ior;
    const equal=(a,b)=>Math.abs(a-b)<1e-5;
    if (spec && (!equal(spec.specularFactor??1,actualSpec?.specularFactor??1) ||
        (spec.specularColorFactor??[1,1,1]).some((x,i)=>!equal(x,(actualSpec?.specularColorFactor??[1,1,1])[i]))))
      throw new Error('Growth changed source material specular values.');
    if (ior && !equal(ior.ior??1.5,actualIor?.ior??1.5)) throw new Error('Growth changed source material index of refraction.');
  }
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
  const sourceJson=validateSource(bytes);
  const primaryColorNeutral = vertexColorsAreNeutral(bytes,sourceJson,'COLOR_0');
  const catalogProjection = validateGrowth(growth);
  const profile=options.componentProfile ? componentProfileForHash(sha256(bytes)) ||
    (verifiesMaplePbrSource(bytes,options.maplePbrOriginal) ? 'japanese-laceleaf-maple' : null) : null;
  if(options.seedGrownIris && profile!=='douglas-iris') throw new Error('Seed-grown iris requires the exact tested Douglas iris component model.');
  const projection = options.seedGrownIris ? seedGrownIrisProjection(catalogProjection) : catalogProjection;
  if (profile && hasVertexColors(sourceJson)) throw new Error('Component profiles cannot verify authored vertex color preservation.');
  if(options.componentProfile&&!profile)throw new Error('A tested component profile is unavailable for this exact source model.');
  // The original flowering asset is a separate appearance reference. New
  // stage sets compare the same vegetative season at every proposed age.
  if (options.season != null && !['source','vegetative'].includes(options.season)) throw new Error('Unknown season request.');
  const season = profile === 'douglas-iris' ? 'vegetative' : (options.season ?? (matchedFoliageProfiles.has(profile) ? 'vegetative' : 'source'));
  if (!['source','vegetative'].includes(season) || (season === 'vegetative' && !matchedFoliageProfiles.has(profile))) throw new Error('Matched foliage season is unavailable for this exact source profile.');
  const requested = options.stages ?? stageKeys;
  if (!Array.isArray(requested) || !requested.length || requested.some(key => !stageKeys.includes(key)) || new Set(requested).size !== requested.length) throw new Error('Select unique catalog growth stages.');
  const stages = stageKeys.filter(key => requested.includes(key));
  active = true;
  try {
    options.signal?.throwIfAborted();
    await checkResources();
    const disk=await fs.statfs(jobDir);
    let availableGb=disk.bavail*disk.bsize/1024**3;
    // The owner-provided capacity script includes purgeable APFS storage.
    const capacity=path.join(os.homedir(),'Developer','claude-reports','_scripts','disk-avail.sh');
    try {
      const {stdout}=await run(capacity,[],{timeout:10000,maxBuffer:32768});
      const measured=Number(stdout.match(/avail_gb=(\d+)/)?.[1]);
      if(Number.isFinite(measured))availableGb=measured;
    } catch (error) {
      if(error.code!=='ENOENT')throw new Error('Could not determine available disk capacity. Try again when the Mac is idle.');
    }
    if (availableGb < 100) throw new Error('Growth stage generation requires at least 100 GB available storage.');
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
    const mapleOriginal=profile==='japanese-laceleaf-maple' && !componentProfileForHash(sha256(bytes))
      ? path.join(directory,'maple-original.glb') : null;
    if(mapleOriginal)await fs.writeFile(mapleOriginal,options.maplePbrOriginal,{flag:'wx'});
    await fs.writeFile(config, JSON.stringify({mapleOriginal,growth:projection, stages, includeUsdz:!!options.includeUsdz, includePreview:!!options.includePreview,profile,season,seedGrownIris:options.seedGrownIris===true}), {flag:'wx'});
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
      if (stage.key!==stages[results.length]) throw new Error('Unexpected growth-stage receipt.');
      const glbPath = path.join(directory,stage.key+'.glb');
      const output = await fs.readFile(glbPath);
      assertMaterialScalars(sourceJson,validateSource(output));
      assertVertexColorPreservation(bytes,output);
      let usdzPath = null;
      let previewPath = null;
      const evidence = {...stage, ...growthAgeEvidence(projection,stage.key), sourceSha256, sourceBytes:bytes.length, candidateSha256:sha256(output), candidateBytes:output.length, estimateLabel:'Model-based visual estimate', mobileBudget:{sourceTriangleCeiling:stage.source.triangles, candidateTriangles:stage.actual.triangles, exceedsOriginalBytes:output.length>bytes.length, onDevicePerformance:'unverified'}, arStatus:'not-requested'};
      if (!validVisualGeometryMetrics(stage.visualGeometryMetrics,sourceSha256,evidence.candidateSha256,results.at(-1)?.evidence,stage.actual)) throw new Error('Growth visual geometry receipt failed verification.');
      if (options.seedGrownIris && stage.key === 'atPlanting') {
        evidence.scenarioPlantingSize = {
          source:IRIS_SEED_SOURCE, basis:'USDA May seedling planting stock usually 3–6 inches or taller',
          illustratedHeightFt:projection.atPlanting.heightFt,
          spreadStatus:'estimated using catalog planting aspect ratio and next-stage bounds',
          catalogTarget:catalogProjection.atPlanting
        };
      }
      const component=stage.componentMorphology;
      if (profile && (!component || component.sourceSha256!==sourceSha256 || component.candidateSha256!==evidence.candidateSha256 || (options.seedGrownIris && component.growthScenario!=='seed-grown-iris'))) throw new Error('Component morphology provenance failed verification.');
      if (season==='vegetative' && (component?.seasonProfile!=='vegetative' || component.retainedInferredFlowerGroups!==0)) throw new Error('Matched foliage-season evidence failed verification.');
      if (options.includeUsdz) {
        const candidate = path.join(directory,stage.key+'.usdz');
        try {
          if (hasVertexColors(sourceJson)) {
            if (stage.usdzVertexColorVerification) evidence.usdzVertexColorVerification = stage.usdzVertexColorVerification;
            if (!primaryColorNeutral) throw new Error('USDZ vertex color parity is unverified for primary material modulation; native export requires a separately validated conversion.');
            if (!stage.usdzVertexColorVerification) throw new Error(stage.usdzError || 'USDZ vertex color data failed independent verification.');
          }
          const usd = await fs.readFile(candidate);
          if (profile && component.usdzSha256!==sha256(usd)) throw new Error('Component morphology USDZ hash mismatch.');
          const checked = await run('/usr/bin/usdchecker',['--arkit',candidate],{signal:options.signal,timeout:60000,maxBuffer:1024*1024});
          if (!stage.usdzPlacementVerified) throw new Error('USD stage placement does not match the generated GLB.');
          usdzPath = candidate;
          evidence.arStatus = 'verified-structure-and-bounds';
          evidence.usdzOpticalParity = 'unverified';
          if (hasVertexColors(sourceJson)) evidence.usdzVertexColorParity = 'verified indexed face-corner values; primary color is neutral; optical parity unverified';
          evidence.usdzSha256 = sha256(usd);
          evidence.usdzBytes = usd.length;
          evidence.usdzValidation = checked.stdout.trim();
        } catch (error) {
          evidence.arStatus = 'failed';
          delete evidence.usdzSha256;
          if (hasVertexColors(sourceJson)) await fs.rename(candidate,path.join(directory,stage.key+'.held.usdz')).catch(error=>{if(error.code!=='ENOENT')throw error;});
          evidence.arError = String(error.stderr || error.message).slice(-1600);
        }
      }
      if (options.includePreview && stage.previewGenerated) {
        const candidate = path.join(directory,stage.key+'.png');
        const preview = await fs.readFile(candidate);
        if (profile && component.previewSha256!==sha256(preview)) throw new Error('Component morphology preview hash mismatch.');
        if (preview.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
          previewPath = candidate;
          evidence.previewSha256 = sha256(preview);
          evidence.previewBytes = preview.length;
        }
      }
      results.push({key:stage.key,glbPath,usdzPath,previewPath,evidence});
    }
    const evidence = {schema:1,createdAt:new Date().toISOString(),catalogRecordId:typeof options.catalogRecordId==='string'?options.catalogRecordId:null,sourceSha256,sourceBytes:bytes.length,source:worker.source,growth:projection,...(options.seedGrownIris?{catalogGrowth:catalogProjection}:{}),stageLabel:'Model-based visual estimate, not measured age-specific geometry',stages:results.map(result=>result.evidence)};
    await fs.writeFile(receiptPath,JSON.stringify(evidence,null,2),{flag:'wx'});
    return {directory,stages:results,receiptPath,evidence};
  } finally { active = false; }
}

module.exports = {validVisualGeometryMetrics,generateGrowthStages,validateGrowth,seedGrownIrisEligible,seedGrownIrisProjection,growthAgeEvidence,componentProfileForHash,checkResources,validateSource,vertexColorsAreNeutral,assertVertexColorPreservation,assertArVertexColorCompatibility};
