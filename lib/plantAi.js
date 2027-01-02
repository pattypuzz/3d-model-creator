/** Local commercial 4B image jobs. A single queue owns the runtime and durable job receipts. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { repairGeometry } = require('./plantGeometry.js');
const { extractBaseColor, swapBaseColor } = require('./plantTexture.js');
const { checkResources } = require('./plantGrowth.js');
const run = promisify(execFile);
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const jobs = new Map();
let queue = Promise.resolve();
let shuttingDown = false;

function runExclusive(operation) {
  if (shuttingDown) throw new Error('The app is shutting down.');
  const next = queue.then(operation);
  queue = next.catch(() => {});
  return next;
}

async function shutdownJobs() {
  shuttingDown = true;
  for (const job of jobs.values()) job.controller.abort();
  await queue;
}

function jobPath(workspace, jobId) {
  if (typeof jobId !== 'string' || !ID.test(jobId)) throw new Error('Invalid job ID.');
  return path.join(workspace.root, 'jobs', jobId);
}

async function writeJob(job, status, message, extra = {}) {
  job.status = { ...job.status, ...extra, status, message, updatedAt: new Date().toISOString() };
  const temporary = path.join(job.dir, `status-${randomUUID()}.tmp`);
  await fs.writeFile(temporary, JSON.stringify(job.status, null, 2), { flag: 'wx' });
  await fs.rename(temporary, path.join(job.dir, 'job.json'));
}

async function waitForHeadroom(job) {
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    job.controller.signal.throwIfAborted();
    if (await checkResources().then(() => true, () => false)) return;
    await writeJob(job, 'queued', 'Waiting for available CPU and memory.');
    await delay(15000, undefined, { signal: job.controller.signal });
  }
  throw new Error('Mac remained busy for five minutes. Retry when compute headroom recovers.');
}

const runtimes = require('./localRuntimes');

async function engineRoot() {
  for (const root of runtimes.mfluxRoots()) {
    try {
      await fs.access(path.join(root, '.venv/bin/mflux-generate-flux2-edit'), require('node:fs').constants.X_OK);
      const weights = await fs.stat(path.join(root, 'weights/flux2-klein-4b-q4'));
      if (!weights.isDirectory()) continue;
      await fs.access(path.join(root, '.venv/bin/python'), require('node:fs').constants.X_OK);
      return root;
    } catch { /* configured path is absent */ }
  }
  throw new Error('Local FLUX.2 engine unavailable. See the Local engines setup in Settings.');
}

async function upscalePython() {
  const python = runtimes.imagePython();
  if (python) return python;
  throw new Error('Local image processing needs Python with Pillow and NumPy. See the Local engines setup in Settings.');
}

async function detailRuntime() {
  const runtime = runtimes.detailRuntime();
  if (runtime) return runtime;
  throw new Error('Local SwinIR detail needs its Python environment and verified checkpoint. See the Local engines setup in Settings.');
}

async function capabilities() {
  const image = await engineRoot().then(() => true, () => false);
  const blender = !!runtimes.blenderExecutable();
  const diagnostics = await runtimes.diagnostics();
  return { image, matte: diagnostics.matte, blender, detail: diagnostics.detail, ...diagnostics };
}

async function processJob(workspace, job) {
  const { assetId, parentVersionId, recipe, materialIndex } = job.status;
  try {
    job.controller.signal.throwIfAborted();
    const { manifest } = await workspace.load(assetId);
    const { bytes, version } = await workspace.readVersion(assetId, parentVersionId);
    if (['texture','geometry'].includes(recipe) ? manifest.kind!=='model3d' : manifest.kind!=='cutout') throw new Error('Choose a compatible source asset for this operation.');
    await waitForHeadroom(job);
    if (recipe === 'geometry') {
      await writeJob(job, 'running', 'Checking geometry and repairing safe topology defects.');
      const repaired = await repairGeometry(bytes, job.dir, { signal: job.controller.signal });
      job.controller.signal.throwIfAborted();
      const result = await workspace.createModelCandidate(assetId, parentVersionId, 'geometry', repaired.output, repaired.evidence);
      await writeJob(job, 'complete', 'Candidate ready for before-and-after review.', { candidateVersionId: result.versions.at(-1).versionId });
      return result;
    }
    if (recipe === 'upscale' || recipe === 'detail') {
      const restoration = recipe === 'detail';
      const runtime = restoration ? await detailRuntime() : { python: await upscalePython() };
      const python = runtime.python;
      const source = path.join(job.dir, `source${path.extname(version.fileName)}`);
      const output = path.join(job.dir, 'candidate.png');
      await fs.writeFile(source, bytes, { flag: 'wx' });
      await writeJob(job, 'running', restoration ? 'Restoring estimated 2× cutout detail locally.' : 'Increasing cutout resolution locally.', { startedAt: new Date().toISOString() });
      const worker = path.join(__dirname, 'plant-worker', restoration ? 'detail_cutout.py' : 'upscale_cutout.py').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
      const args = restoration ? ['-B', worker, source, output, runtime.weights] : [worker, source, output];
      const receipt = await run(python, args, { signal: job.controller.signal, timeout: restoration ? 240000 : 90000, maxBuffer: 1024 * 1024 });
      await fs.writeFile(path.join(job.dir, 'worker.log'), (receipt.stdout || '') + (receipt.stderr || ''));
      job.controller.signal.throwIfAborted();
      const evidence = JSON.parse(await fs.readFile(path.join(job.dir, 'receipt.json'), 'utf8'));
      const image = await fs.readFile(output);
      job.controller.signal.throwIfAborted();
      const baseline = restoration ? await fs.readFile(path.join(job.dir, 'constrained-baseline.png')) : undefined;
      const result = await workspace.createImageCandidate(assetId, parentVersionId, recipe, image, { ...evidence, reviewRequirements: ['Plant-only base at the soil line, with no visible soil, ground patch, or disc.', ...(restoration ? ['Compare estimated leaf veins and blades with the exact same-resolution resampling baseline.'] : [])] }, baseline);
      await writeJob(job, 'complete', 'Higher-resolution candidate ready for before-and-after review.', { candidateVersionId: result.versions.at(-1).versionId });
      return result;
    }
    const engine = await engineRoot();
    const texture=recipe==='texture'?extractBaseColor(bytes,materialIndex):null;
    const source = path.join(job.dir, `source${texture?(texture.format==='jpeg'?'.jpg':'.png'):path.extname(version.fileName)}`), output = path.join(job.dir, 'candidate.png');
    await fs.writeFile(source, texture?texture.bytes:bytes, { flag: 'wx' });
    const name = [manifest.plantName || manifest.name, manifest.botanicalName, manifest.cultivar].filter(Boolean).join(' · ');
    if (recipe === 'regenerate') {
      // The picked catalog Arm A prompt is reused verbatim; the supplied exact reference is local.
      const { realPrompt, FIX } = await import('./plant-worker/plantPrompt.mjs');
      const facts = { commonName: manifest.plantName || manifest.name, botanicalName: manifest.botanicalName || '', category: manifest.category || '', visualTraits: manifest.visualTraits || {}, shortDescription: manifest.catalogDescription || '' };
      await fs.writeFile(path.join(job.dir, 'prompt.txt'), realPrompt(name, `Use the exact supplied catalog reference for botanical identity. ${facts.shortDescription}`, facts, FIX.soil), { flag: 'wx' });
    }
    job.controller.signal.throwIfAborted();
    await writeJob(job, 'running', 'Generating the local reference-guided candidate.', { startedAt: new Date().toISOString() });
    const matte = runtimes.mattingRuntime();
    const env = matte ? { ...process.env, ISCAPE_PLANT_MATTING_HOME: matte.root } : process.env;
    const receipt = await run(path.join(engine, '.venv/bin/python'), [path.join(__dirname, 'plant-worker/edit.py').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`), source, output, engine, recipe, name], { env, signal: job.controller.signal, timeout: 360000, maxBuffer: 1024 * 1024 });
    await fs.writeFile(path.join(job.dir, 'worker.log'), (receipt.stdout || '') + (receipt.stderr || ''));
    job.controller.signal.throwIfAborted();
    await writeJob(job, 'running', 'Verifying and saving the local candidate.');
    const evidence = JSON.parse(await fs.readFile(path.join(job.dir, 'receipt.json'), 'utf8'));
    // Once the immutable candidate has been published, cancellation must not discard it.
    const image=await fs.readFile(output);
    let result;
    if(texture){const swapped=await swapBaseColor(bytes,materialIndex,image);job.controller.signal.throwIfAborted();result=await workspace.createModelCandidate(assetId,parentVersionId,'texture',swapped.output,{...evidence,...swapped.evidence,materialIndex});}
    else result=await workspace.createImageCandidate(assetId, parentVersionId, recipe, image, { ...evidence, reviewRequirements: ['Plant-only base at the soil line, with no visible soil, ground patch, or disc.'] });
    await writeJob(job, 'complete', 'Candidate ready for before-and-after review.', { candidateVersionId: result.versions.at(-1).versionId });
    return result;
  } catch (error) {
    const canceled = job.controller.signal.aborted;
    await writeJob(job, canceled ? 'canceled' : 'failed', canceled ? 'Job canceled. The source remains intact.' : error.message);
    throw new Error(job.status.message);
  } finally { jobs.delete(job.status.jobId); }
}

async function runAi(workspace, assetId, parentVersionId, recipe, jobId = randomUUID(), materialIndex = 0) {
  if (shuttingDown) throw new Error('The app is shutting down.');
  if (!['restore', 'regenerate', 'texture', 'geometry', 'upscale', 'detail'].includes(recipe)) throw new Error('Unsupported enhancement operation.');
  if (jobs.has(jobId)) throw new Error('Job ID already exists.');
  const dir = jobPath(workspace, jobId);
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await fs.mkdir(dir); // Exclusive creation also prevents reuse of a historical ID.
  const job = { dir, controller: new AbortController(), status: { jobId, assetId, parentVersionId, recipe, materialIndex, createdAt: new Date().toISOString() } };
  jobs.set(jobId, job);
  await writeJob(job, 'queued', 'Waiting in the local enhancement queue.');
  if (shuttingDown) job.controller.abort();
  const next = queue.then(() => processJob(workspace, job));
  queue = next.catch(() => {});
  return next;
}

async function getJobStatus(workspace, jobId) {
  const active = jobs.get(jobId);
  if (active) return active.status;
  try {
    const status = JSON.parse(await fs.readFile(path.join(jobPath(workspace, jobId), 'job.json'), 'utf8'));
    // No implicit resume after an app restart. The source and outputs remain available for inspection.
    if (['queued', 'running'].includes(status.status)) return { ...status, status: 'interrupted', message: 'Previous session ended before the job completed. Retry explicitly.' };
    return status;
  } catch (error) { if (error.code === 'ENOENT') return { jobId, status: 'unknown', message: 'Job not started yet.' }; throw error; }
}

function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return { canceled: false };
  job.controller.abort();
  return { canceled: true };
}

module.exports = { runAi, getJobStatus, cancelJob, runExclusive, shutdownJobs, capabilities };
