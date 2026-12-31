/** Generate a new cutout locally. The image is a proposed illustration until a person reviews it. */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID, randomInt } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { readCatalogPlant } = require('./catalogHub');
const { checkResources } = require('./plantGrowth');
const run = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const PNG_SIGNATURE = Buffer.from([137,80,78,71,13,10,26,10]);

function optionalText(value, name, max) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(value)) throw new Error(`Invalid ${name}.`);
  return value.trim();
}

async function prepareCreation(request, lookup = readCatalogPlant) {
  const catalogSlug = optionalText(request?.catalogSlug,'catalog plant slug',200);
  const botanicalName = optionalText(request?.botanicalName,'botanical name',200);
  const notes = optionalText(request?.notes,'appearance notes',1500);
  const size = request?.size ?? 1024;
  if (![1024,1536].includes(size)) throw new Error('Choose a 1024 or 1536 pixel cutout.');
  const plant = catalogSlug ? await lookup(catalogSlug) : null;
  if (plant && (!plant.enabled || !plant.botanicalName?.trim())) throw new Error('Choose an enabled catalog record with a botanical name.');
  if (!plant && (!botanicalName || !notes)) throw new Error('Provide a botanical name and describe the visible plant form, or use a catalog record.');
  const identity = plant?.botanicalName || botanicalName;
  if (plant && botanicalName && botanicalName !== identity) throw new Error('The typed botanical name differs from the exact catalog record.');
  const name = plant?.name || identity;
  const { realPrompt, FIX } = await import('./plant-worker/plantPrompt.mjs');
  const facts = { commonName: name, botanicalName: identity, category: plant?.category || '', visualTraits: plant?.visualTraits || {}, shortDescription: plant?.catalogDescription || '' };
  const description = [plant?.catalogDescription,notes].filter(Boolean).join(' ');
  const sourceForm = typeof plant?.visualTraits?.form === 'string' ? plant.visualTraits.form.trim() : '';
  if (!description && !sourceForm) throw new Error('Add visible appearance notes for this catalog plant before creating a cutout.');
  // Honor the record's stated form; the generic regeneration habit rules are not evidence of a new species' shape.
  const exactHabit = sourceForm ? `the catalog's stated ${sourceForm} form and the visible details specified above` : 'the form and visible botanical details described above';
  const prompt = realPrompt([name, identity !== name ? identity : '',plant?.cultivar].filter(Boolean).join(' · '),description,facts,`${FIX.soil} ${FIX.roots}`,exactHabit);
  const metadata = { plantName:name, botanicalName:identity, cultivar:plant?.cultivar || null, category:plant?.category || null,
    catalogRecordId:plant?.slug || null, catalogDescription:plant?.catalogDescription || null, visualTraits:plant?.visualTraits || null };
  return { metadata, size, prompt, notes, catalogUpdateTime:plant?.updateTime || null };
}

async function enginePaths() {
  for (const root of [process.env.ISCAPE_PLANT_MFLUX_HOME, path.join(os.homedir(),'AI','plant-enhancement','mflux'),path.join(os.homedir(),'Developer','_out','2026-12-28-local-botanical-benchmark','mflux')].filter(Boolean)) {
    const generator = path.join(root,'.venv/bin/mflux-generate-flux2');
    const weights = path.join(root,'weights/flux2-klein-4b-q4');
    const python = path.join(root,'.venv/bin/python');
    try {
      await Promise.all([fs.access(generator,require('node:fs').constants.X_OK),fs.access(python,require('node:fs').constants.X_OK),fs.access(weights)]);
    } catch { continue; }
    const matting = process.env.ISCAPE_PLANT_MATTING_HOME || path.join(os.homedir(),'Developer','_tools','plant-enhancement-matting');
    const mattePython = path.join(matting,'.venv/bin/python');
    const matteModel = path.join(matting,'birefnet-matting.onnx');
    try { await Promise.all([fs.access(mattePython,require('node:fs').constants.X_OK),fs.access(matteModel)]); }
    catch { throw new Error('Install the local BiRefNet semantic matting model before creating a cutout.'); }
    return { root, generator, weights, python, mattePython, matteModel };
  }
  throw new Error('Install the local FLUX.2 Klein 4B text-to-image engine before creating a plant.');
}

function pngSize(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0,8).equals(PNG_SIGNATURE) || bytes.subarray(12,16).toString() !== 'IHDR') throw new Error('The generated output is not a PNG.');
  return [bytes.readUInt32BE(16),bytes.readUInt32BE(20)];
}

async function publishCreation(workspace, prepared, raw, matte, evidence) {
  const actual = pngSize(raw);
  const matteSize = pngSize(matte);
  if (actual.some((n,i) => n !== matteSize[i] || n !== prepared.size) || matte[25] !== 6) throw new Error('The semantic cutout did not preserve the requested RGBA dimensions.');
  if (!Number.isFinite(evidence.alphaCoverage) || evidence.alphaCoverage < .01 || evidence.alphaCoverage > .95 || evidence.edgeCoverage !== 0) throw new Error('The generated matte is empty, nearly full, or clipped at the image edge. Adjust the description and try again.');
  const baseAudit = await require('./plantBase').auditBase(matte);
  const generation = { model:'FLUX.2 Klein 4B Q4', modelLicense:'Apache-2.0', prompt:prepared.prompt, requestedDimensions:[prepared.size,prepared.size], actualDimensions:actual, notes:prepared.notes, catalogUpdateTime:prepared.catalogUpdateTime, identityStatus:'unverified', rawSha256:sha256(raw), cutoutSha256:sha256(matte), ...evidence.generation };
  return workspace.importBytes({bytes:raw,ext:'.png',name:'Generated plant.png',generatedCandidate:{bytes:matte,evidence:{...generation,matte:evidence,baseAudit,reviewRequirements:['Verify exact species/cultivar against real photographs.','Check whole plant habit, alpha edges and natural plant-only base, without soil, cast shadows or ground.']}}},prepared.metadata);
}

function workerPath(name) { return path.join(__dirname,'plant-worker',name).replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`); }

async function createPlant(workspace, request, {signal} = {}) {
  signal?.throwIfAborted();
  const prepared = await prepareCreation(request);
  signal?.throwIfAborted();
  const tools = await enginePaths();
  try { await checkResources(); } catch { throw new Error('The Mac is busy. Retry plant creation when compute headroom recovers.'); }
  const jobId = randomUUID();
  const jobDir = path.join(workspace.root,'creation-jobs',jobId);
  await fs.mkdir(jobDir,{recursive:true});
  const configPath = path.join(jobDir,'request.json');
  const seed = randomInt(1, 2147483647);
  await fs.writeFile(configPath,JSON.stringify({ ...prepared,seed },null,2),{flag:'wx'});
  const env = {...process.env,HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',HF_HOME:path.join(tools.root,'hf-home'),PYTHONDONTWRITEBYTECODE:'1'};
  const rawPath = path.join(jobDir,'raw.png'), cutoutPath = path.join(jobDir,'cutout.png');
  // Separate bounded child calls keep an interrupted local creation in its job directory.
  signal?.throwIfAborted();
  await run(tools.generator,['--model',tools.weights,'--base-model','flux2-klein-4b','--prompt',prepared.prompt,'--width',String(prepared.size),'--height',String(prepared.size),'--steps','4','--seed',String(seed),'--output',rawPath],{env,signal,timeout:240000,maxBuffer:2*1024*1024});
  signal?.throwIfAborted();
  await run(tools.mattePython,[workerPath('matte.py'),rawPath,cutoutPath,tools.matteModel],{env,signal,timeout:150000,maxBuffer:1024*1024});
  const [raw,matte,matteEvidence] = await Promise.all([fs.readFile(rawPath),fs.readFile(cutoutPath),fs.readFile(path.join(jobDir,'cutout.matte.json'),'utf8').then(JSON.parse)]);
  signal?.throwIfAborted();
  const result = await publishCreation(workspace,prepared,raw,matte,{...matteEvidence,generation:{jobId,seed,steps:4}});
  await fs.writeFile(path.join(jobDir,'receipt.json'),JSON.stringify({assetId:result.assetId,versionId:result.versions.at(-1).versionId,rawSha256:sha256(raw),cutoutSha256:sha256(matte)},null,2),{flag:'wx'});
  return result;
}
module.exports = { createPlant, prepareCreation, publishCreation };
