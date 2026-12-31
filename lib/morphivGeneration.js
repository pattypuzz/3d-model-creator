/** Recover a paid text-to-3D request without submitting it twice. */
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const ENDPOINTS = new Set(['fal-ai/hyper3d/rodin', 'tripo3d/tripo/v2.5/image-to-3d', 'fal-ai/hunyuan3d/v2']);
const MAX_MODEL = 256 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[a-zA-Z0-9-]{1,128}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
class DefinitiveProviderError extends Error {}

async function readBounded(response, maximum) {
  const length = Number(response.headers.get('content-length'));
  if (length > maximum) {
    await response.body?.cancel();
    throw new Error('Provider response exceeds the supported size.');
  }
  if (!response.body) throw new Error('Provider response body is missing.');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) throw new Error('Provider response exceeds the supported size.');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total);
}

function approvedModelUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Provider did not return a valid model URL.'); }
  const trusted = url.hostname === 'fal.media' || url.hostname.endsWith('.fal.media') ||
    url.hostname === 'storage.googleapis.com';
  if (url.protocol !== 'https:' || !trusted || url.username || url.password || url.port) {
    throw new Error('Provider returned a model URL outside its supported HTTPS storage.');
  }
  return url.href;
}

function verifyEmbeddedGlb(bytes) {
  if (bytes.length < 20 || bytes.length > MAX_MODEL || bytes.toString('ascii', 0, 4) !== 'glTF' ||
      bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length) {
    throw new Error('Provider did not return a complete GLB 2.0 model.');
  }
  const { json } = require('./plantEnhancement.js').parseGlb(bytes);
  if (!json.meshes.some(mesh => Array.isArray(mesh.primitives) && mesh.primitives.some(primitive =>
    Number.isInteger(primitive.attributes?.POSITION) && json.accessors?.[primitive.attributes.POSITION]?.count > 0)) ||
    (json.images ?? []).some(image => !Number.isInteger(image.bufferView) || !json.bufferViews?.[image.bufferView])) {
    throw new Error('Provider GLB must contain embedded drawable geometry and images.');
  }
  return bytes;
}

// Explicit queue calls prevent a library's automatic POST retries from
// resubmitting a paid request whose response was lost. Only GET is retried by
// reopening the same local job. The authorization header never reaches media.
function createQueueProvider(key, endpoint, buildInput, extractUrl, fetcher = fetch) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('Save your fal.ai key in Settings before generating a model.');
  if (!ENDPOINTS.has(endpoint)) throw new Error('Unsupported generation endpoint.');
  const queue = `https://queue.fal.run/${endpoint.split('/').slice(0,2).join('/')}`;
  async function json(url, options = {}) {
    const response = await fetcher(url, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Key ${key.trim()}`, 'Content-Type': 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel();
      const rejected = options.method === 'POST' && response.status >= 400 && response.status < 500 && response.status !== 408;
      const terminalResult = options.result === true && response.status === 422;
      const ErrorType = rejected || terminalResult ? DefinitiveProviderError : Error;
      throw new ErrorType(`Provider request failed (HTTP ${response.status}).`);
    }
    return JSON.parse((await readBounded(response, 1024 * 1024)).toString('utf8'));
  }
  function requestPath(requestId) {
    if (!REQUEST_ID.test(requestId)) throw new Error('Invalid saved provider request ID.');
    return `${queue}/requests/${requestId}`;
  }
  return {
    async submit(prompt) {
      let body;
      try { body = JSON.stringify(await buildInput(prompt)); }
      catch (error) { throw new DefinitiveProviderError(`Generation input preparation failed: ${error.message}`); }
      const response = await json(`https://queue.fal.run/${endpoint}`, {
        method: 'POST', body,
      });
      if (typeof response.request_id !== 'string' || !REQUEST_ID.test(response.request_id)) {
        throw new Error('Provider did not confirm a request ID.');
      }
      return response.request_id;
    },
    async retrieve(requestId, progress) {
      const deadline = Date.now() + 10 * 60_000;
      const url = requestPath(requestId);
      for (;;) {
        const status = await json(`${url}/status`);
        if (status.status === 'COMPLETED') break;
        if (['FAILED','ERROR','CANCELLED','CANCELED'].includes(status.status)) throw new DefinitiveProviderError(`Provider request ended with status ${status.status}.`);
        if (!['IN_QUEUE', 'IN_PROGRESS'].includes(status.status)) throw new Error('Provider returned an unexpected queue status.');
        progress(status.status === 'IN_QUEUE' ? 'Waiting in the provider queue…' : 'Generating the model…');
        if (Date.now() >= deadline) throw new Error('Provider is still processing. Generate with the same description to resume this request.');
        await delay(3000);
      }
      const result = await json(url, { result:true });
      const modelUrl = approvedModelUrl(extractUrl(result));
      progress('Downloading the original generated model…');
      const response = await fetcher(modelUrl, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Model download failed (HTTP ${response.status}).`);
      }
      return readBounded(response, MAX_MODEL);
    },
  };
}

function createRodinProvider(key, fetcher = fetch) {
  return createQueueProvider(key, 'fal-ai/hyper3d/rodin',
    prompt => ({ prompt, geometry_file_format: 'glb', material: 'PBR' }), result => result.model_mesh?.url, fetcher);
}

async function readRegular(file, limit) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error('Invalid generation recovery file.');
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) throw new Error('Generation recovery file changed during reading.');
    return bytes;
  } finally { await handle.close(); }
}

async function publish(file, bytes) {
  const temporary = `${file}.${randomUUID()}.pending`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, file);
}

/** Same project, semantic revision and trimmed description address one recoverable paid job. */
async function recoverableGeneration({ root, projectId, revision, prompt, provider, add, progress = () => {} }) {
  const description = prompt.trim();
  const promptSHA256 = hash(description);
  const jobKey = value => hash(JSON.stringify([projectId, value, description, 'fal-ai/hyper3d/rodin']));
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const realRoot = await fs.realpath(root);
  let jobId = jobKey(revision);
  let originalRevision = revision;
  // A scene can change while the provider is processing. Resume the existing
  // request for the same description and project across revisions.
  const pending = [];
  for (const entry of await fs.readdir(realRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !HASH.test(entry.name)) continue;
    let receipt;
    try { receipt = JSON.parse((await readRegular(path.join(realRoot, entry.name, 'receipt.json'), 16 * 1024)).toString('utf8')); }
    catch (error) { if (error.code === 'ENOENT' && entry.name !== jobId) continue; throw error; }
    if (receipt.projectId === projectId && receipt.promptSHA256 === promptSHA256 && !['committed','failed'].includes(receipt.phase)) {
      if (receipt.schema !== 1 || receipt.jobId !== entry.name || jobKey(receipt.revision) !== entry.name) throw new Error('Invalid outstanding generation receipt.');
      pending.push(receipt);
    }
  }
  if (pending.length > 1) throw new Error('More than one outstanding request matches this description. Resolve the saved requests before generating again.');
  if (pending.length === 1) {
    jobId = pending[0].jobId;
    originalRevision = pending[0].revision;
  }
  const directory = path.join(realRoot, jobId);
  const receiptPath = path.join(directory, 'receipt.json');
  const modelPath = path.join(directory, 'model.glb');
  const save = state => publish(receiptPath, Buffer.from(JSON.stringify(state) + '\n'));
  async function submit(state) {
    await save(state);
    let requestId;
    try { requestId = await provider.submit(description); }
    catch (error) {
      if (error instanceof DefinitiveProviderError) {
        await save({ ...state, phase:'failed', failure:error.message });
        throw error;
      }
      throw new Error(`${error.message} Submission is unconfirmed; check request history before requesting another model.`);
    }
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('Provider did not confirm a request ID.');
    const queued = { ...state, phase:'queued', requestId };
    await save(queued);
    return queued;
  }
  let state;
  let created = false;
  try { await fs.mkdir(directory, { mode: 0o700 }); created = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (created) {
    // This state is written before the one paid POST. If its response is
    // lost, fail closed rather than silently purchasing a second result.
    state = await submit({ schema:1,jobId,phase:'submitting',projectId,revision,promptSHA256,attempt:1 });
  } else {
    if (await fs.realpath(directory) !== directory) throw new Error('Invalid generation recovery directory.');
    state = JSON.parse((await readRegular(receiptPath, 16 * 1024)).toString('utf8'));
    if (state.schema !== 1 || state.jobId !== jobId || state.projectId !== projectId || state.revision !== originalRevision ||
        state.promptSHA256 !== promptSHA256 || !['submitting', 'queued', 'downloaded', 'committed', 'failed'].includes(state.phase)) {
      throw new Error('Generation recovery receipt does not match this scene revision.');
    }
    if (state.phase === 'failed') {
      const history = [...(state.attemptHistory ?? []), { requestId:state.requestId ?? null, failure:state.failure, retainedResponse:state.retainedResponse ?? null, attempt:state.attempt ?? 1 }];
      progress('Submitting a new request after the provider confirmed the previous rejection…');
      state = await submit({ schema:1,jobId,phase:'submitting',projectId,revision:originalRevision,promptSHA256,attempt:(state.attempt ?? 1)+1,attemptHistory:history });
    } else progress('Resuming the existing provider request…');
    if (state.phase === 'submitting') {
      throw new Error('The previous submission was not confirmed. Check your fal.ai request history before requesting another model; no second request was sent.');
    }
    if (typeof state.requestId !== 'string' || !REQUEST_ID.test(state.requestId)) throw new Error('Invalid saved provider request ID.');
    if (state.phase === 'committed') throw new Error('This model was already added. Reopen the current scene to continue editing.');
  }
  let bytes;
  if (state.phase === 'downloaded') {
    bytes = await readRegular(modelPath, MAX_MODEL);
    if (!HASH.test(state.modelSHA256) || hash(bytes) !== state.modelSHA256) throw new Error('Recovered model integrity check failed.');
  } else {
    try { bytes = Buffer.from(await provider.retrieve(state.requestId, progress)); }
    catch (error) {
      if (error instanceof DefinitiveProviderError) await save({ ...state, phase:'failed', failure:error.message });
      throw error;
    }
    if (!bytes.length || bytes.length > MAX_MODEL) throw new Error('Provider model response exceeded the supported size or was empty.');
    await publish(modelPath, bytes);
    state = { ...state, phase: 'downloaded', modelSHA256: hash(bytes) };
    await save(state);
  }
  try { verifyEmbeddedGlb(bytes); }
  catch (error) {
    const failedFile = path.join(directory, `failed-model-${randomUUID()}.glb`);
    await fs.rename(modelPath, failedFile);
    await save({ ...state, phase:'queued', failure:error.message, retainedResponse:path.basename(failedFile) });
    throw new Error(`${error.message} Original provider response retained at ${failedFile}`);
  }
  try {
    const result = await add(bytes, { jobId, requestId: state.requestId, modelSHA256: state.modelSHA256 });
    await save({ ...state, phase: 'committed', committedAgainstRevision: revision });
    return result;
  } catch (error) {
    throw new Error(`${error.message} Original generated model retained at ${modelPath}`);
  }
}

module.exports = { DefinitiveProviderError, createQueueProvider, createRodinProvider, recoverableGeneration, verifyEmbeddedGlb, approvedModelUrl, readBounded };
