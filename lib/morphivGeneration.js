/** Recover a paid text-to-3D request without submitting it twice. */
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const ENDPOINTS = new Set(['fal-ai/hyper3d/rodin', 'tripo3d/tripo/v2.5/image-to-3d', 'fal-ai/hunyuan3d/v2']);
const MAX_MODEL = 256 * 1024 * 1024;
const MAX_RECEIPT = 16 * 1024;
const MAX_LEGACY_RECEIPT = 4 * 1024 * 1024;
const RECENT_ATTEMPTS = 5;
const HASH = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[a-zA-Z0-9-]{1,128}$/;
const REJECTED_SUBMISSIONS = new Set([400,401,402,403,404,405,406,411,413,414,415,422,429]);
const hash = value => createHash('sha256').update(value).digest('hex');
class DefinitiveProviderError extends Error {}
class InvalidCompletedResultError extends Error {}
class InvalidProviderResponseError extends Error {}

async function readBounded(response, maximum) {
  const length = Number(response.headers.get('content-length'));
  if (length > maximum) {
    await response.body?.cancel();
    throw new InvalidProviderResponseError('Provider response exceeds the supported size.');
  }
  if (!response.body) throw new InvalidProviderResponseError('Provider response body is missing.');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) throw new InvalidProviderResponseError('Provider response exceeds the supported size.');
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

/** Provider assets must contain a complete surface in their active scene. */
function verifyDrawableTriangles(bytes) {
  const { json } = require('./plantEnhancement.js').parseGlb(bytes);
  const pending = [...(json.scenes?.[json.scene ?? 0]?.nodes ?? [])];
  const visited = new Set();
  let triangles = false;
  while (pending.length) {
    const index = pending.pop();
    if (visited.has(index)) continue;
    visited.add(index);
    const node = json.nodes?.[index];
    if (!node) throw new Error('Invalid active scene node.');
    pending.push(...(node.children ?? []));
    for (const primitive of json.meshes?.[node.mesh]?.primitives ?? []) {
      const mode = primitive.mode ?? 4;
      if (![4, 5, 6].includes(mode)) continue;
      const positionCount = json.accessors?.[primitive.attributes?.POSITION]?.count;
      const count = primitive.indices === undefined ? positionCount : json.accessors?.[primitive.indices]?.count;
      if (!Number.isInteger(positionCount) || positionCount < 3 || !Number.isInteger(count) || count < 3 || (mode === 4 && count % 3 !== 0)) {
        throw new Error('Provider model contains an incomplete triangle surface.');
      }
      triangles = true;
    }
  }
  if (!triangles) throw new Error('Provider model has no drawable triangle surface in its active scene.');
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
      const rejected = options.method === 'POST' && REJECTED_SUBMISSIONS.has(response.status);
      const invalidResult = options.result === true && response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status);
      const ErrorType = rejected ? DefinitiveProviderError : invalidResult ? InvalidCompletedResultError : Error;
      throw new ErrorType(`Provider request failed (HTTP ${response.status}).`);
    }
    const body = await readBounded(response, 1024 * 1024);
    try { return JSON.parse(body.toString('utf8')); }
    catch { throw new InvalidProviderResponseError('Provider returned invalid JSON.'); }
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
    async retrieve(requestId, progress, onCompleted = () => {}) {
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
      await onCompleted();
      let result, modelUrl;
      try { result = await json(url, { result:true }); }
      catch (error) {
        if (error instanceof InvalidProviderResponseError) throw new InvalidCompletedResultError(error.message);
        throw error;
      }
      try { modelUrl = approvedModelUrl(extractUrl(result)); }
      catch (error) { throw new InvalidCompletedResultError(error.message); }
      progress('Downloading the original generated model…');
      const response = await fetcher(modelUrl, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
      if (!response.ok) {
        await response.body?.cancel();
        const ErrorType = response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status) ? InvalidCompletedResultError : Error;
        throw new ErrorType(`Model download failed (HTTP ${response.status}).`);
      }
      try { return await readBounded(response, MAX_MODEL); }
      catch (error) {
        if (error instanceof InvalidProviderResponseError) throw new InvalidCompletedResultError(error.message);
        throw error;
      }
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
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('Generation recovery file changed during reading.');
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

async function writeTemporary(file, bytes) {
  const temporary = `${file}.${randomUUID()}.pending`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  return temporary;
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function publish(file, bytes) {
  await fs.rename(await writeTemporary(file, bytes), file);
  await syncDirectory(path.dirname(file));
}

// Archive receipts before replacing them. If a write was interrupted after the
// archive was made, its next attempt must match the already archived bytes.
async function archive(file, bytes) {
  const temporary = await writeTemporary(file, bytes);
  try { await fs.link(temporary, file); }
  catch (error) {
    if (error.code !== 'EEXIST' || !bytes.equals(await readRegular(file, MAX_LEGACY_RECEIPT))) throw error;
  } finally { await fs.unlink(temporary); }
  await syncDirectory(path.dirname(file));
}

const PHASES = new Set(['submitting', 'queued', 'downloaded', 'committed', 'failed', 'invalid-result']);
const TERMINAL_PHASES = new Set(['committed', 'failed']);
const validText = value => typeof value === 'string' && value.length > 0 && Buffer.byteLength(JSON.stringify(value)) <= 512;
const validRequestId = value => typeof value === 'string' && REQUEST_ID.test(value);
const validHash = value => typeof value === 'string' && HASH.test(value);
const validAttempt = value => Number.isSafeInteger(value) && value >= 1;
const validRetainedResponse = value => typeof value === 'string' && value.length <= 128 && /^failed-model-[a-f0-9-]+\.glb$/.test(value);
const failureText = value => String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').slice(0,512).trim() || 'Provider result could not be recovered.';
const receiptBytes = value => Buffer.from(JSON.stringify(value) + '\n');

function attemptSummary(state) {
  return { attempt:state.attempt ?? 1, requestId:state.requestId ?? null,
    failure:failureText(state.failure).slice(0,240), retainedResponse:state.retainedResponse ?? null };
}

function compactReceipt(state) {
  const receipt = { schema:2, jobId:state.jobId, phase:state.phase, projectId:state.projectId, revision:state.revision,
    promptSHA256:state.promptSHA256, attempt:state.attempt ?? 1,
    attemptHistory:(state.attemptHistory ?? []).slice(-RECENT_ATTEMPTS).map(attemptSummary) };
  for (const key of ['requestId', 'modelSHA256', 'retainedResponse', 'committedAgainstRevision']) {
    if (state[key] !== undefined) receipt[key] = state[key];
  }
  if (state.failure !== undefined) receipt.failure = failureText(state.failure);
  if (state.completedResult === true || ['downloaded','committed'].includes(state.phase) || (state.phase === 'invalid-result' && !state.replacementUncertain)) receipt.completedResult = true;
  if (state.replacementUncertain === true) receipt.replacementUncertain = true;
  return receipt;
}

async function readReceipt(directory, jobId) {
  if (await fs.realpath(directory) !== directory) throw new Error('Invalid generation recovery directory.');
  const bytes = await readRegular(path.join(directory, 'receipt.json'), MAX_LEGACY_RECEIPT);
  let state = JSON.parse(bytes.toString('utf8'));
  if (!state || ![1,2].includes(state.schema) || (state.schema === 2 && bytes.length > MAX_RECEIPT) ||
      state.jobId !== jobId || !validText(state.projectId) || !validText(state.revision) || !validHash(state.promptSHA256) ||
      !PHASES.has(state.phase) || !validAttempt(state.attempt ?? 1) ||
      (!['submitting','failed'].includes(state.phase) && !validRequestId(state.requestId)) ||
      (state.requestId !== undefined && !validRequestId(state.requestId)) ||
      (['downloaded','committed'].includes(state.phase) && !validHash(state.modelSHA256)) ||
      (state.modelSHA256 !== undefined && !validHash(state.modelSHA256)) ||
      (state.retainedResponse !== undefined && !validRetainedResponse(state.retainedResponse)) ||
      (state.failure !== undefined && typeof state.failure !== 'string') ||
      (['failed','invalid-result'].includes(state.phase) && !state.failure) ||
      (state.completedResult !== undefined && state.completedResult !== true) ||
      (state.replacementUncertain !== undefined && state.replacementUncertain !== true) ||
      (state.committedAgainstRevision !== undefined && !validText(state.committedAgainstRevision)) ||
      (state.attemptHistory !== undefined && (!Array.isArray(state.attemptHistory) || state.attemptHistory.some(attempt =>
        !attempt || !validAttempt(attempt.attempt ?? 1) || (attempt.requestId != null && !validRequestId(attempt.requestId)) ||
        (attempt.retainedResponse != null && !validRetainedResponse(attempt.retainedResponse)) || typeof attempt.failure !== 'string')))) {
    throw new Error('Invalid generation recovery receipt.');
  }
  // Earlier builds classified almost every POST 4xx as rejected and did not
  // record COMPLETED before attempting the result GET. Preserve ambiguity for
  // both cases across revisions and future receipt upgrades.
  if (state.schema === 1) {
    if (state.phase === 'failed' && !state.requestId) {
      const status = /^Provider request failed \(HTTP (\d{3})\)\.$/.exec(state.failure);
      if (!state.failure.startsWith('Generation input preparation failed: ') && !REJECTED_SUBMISSIONS.has(Number(status?.[1]))) {
        state = { ...state, phase:'submitting' };
      }
    } else if (['queued','failed'].includes(state.phase) && validRequestId(state.requestId)) {
      const knownCompleted = Boolean(state.retainedResponse || state.modelSHA256 || state.failure === 'Provider request failed (HTTP 422).');
      state = { ...state, replacementUncertain:true, ...(knownCompleted && { completedResult:true }) };
      if (state.phase === 'failed' || knownCompleted) state = { ...state, phase:'invalid-result', failure:failureText(state.failure) };
    }
  }
  if (state.phase === 'failed' && (state.completedResult || state.replacementUncertain)) {
    throw new Error('The previous provider result is uncertain and cannot authorize a replacement request.');
  }
  return { state, bytes };
}

function recoveryBlocked(directory, error) {
  return new Error(`Saved generation receipt needs repair at ${directory}: ${error.message}. Check the provider request history and restore the receipt before generating again; no new request was sent.`);
}

// The old layout keyed only by project, revision and plaintext description.
// A valid flat receipt can be identified and moved without changing its job ID.
// An unreadable flat receipt cannot be attributed to any input: its random or
// prior revision prevents deducing scope from the directory name alone.
async function migrateLegacyReceipts(root, scope, jobKey, projectId, promptSHA256) {
  for (const entry of await fs.readdir(root, { withFileTypes:true })) {
    if (!HASH.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    try {
      const { state } = await readReceipt(directory, entry.name);
      const matches = state.projectId === projectId && state.promptSHA256 === promptSHA256;
      const matchesId = jobKey(state.revision) === entry.name;
      if (matches !== matchesId) throw new Error('Legacy receipt identity does not match its job ID.');
      if (matches) {
        const destination = path.join(scope, entry.name);
        try { await fs.lstat(destination); throw new Error('Both legacy and scoped receipts exist.'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await fs.rename(directory, destination);
        await syncDirectory(scope);
        await syncDirectory(root);
      }
    } catch (error) { throw recoveryBlocked(directory, error); }
  }
}

const activeScopes = new Set();

/** Same project and description share a recovery scope across scene revisions. */
async function recoverableGeneration({ root, projectId, revision, prompt, provider, add, progress = () => {}, confirmRecovery }) {
  const description = prompt.trim();
  if (!validText(projectId) || !validText(revision) || !description) throw new Error('Invalid generation scope.');
  const promptSHA256 = hash(description);
  const jobKey = value => hash(JSON.stringify([projectId, value, description, 'fal-ai/hyper3d/rodin']));
  await fs.mkdir(root, { recursive:true, mode:0o700 });
  const realRoot = await fs.realpath(root);
  const scope = path.join(realRoot, `scope-${hash(JSON.stringify([projectId,promptSHA256]))}`);
  if (activeScopes.has(scope)) throw new Error('A generation request for this input is already in progress.');
  activeScopes.add(scope);
  try {
    await fs.mkdir(scope, { recursive:true, mode:0o700 });
    await syncDirectory(realRoot);
    if (await fs.realpath(scope) !== scope) throw new Error('Invalid generation recovery scope.');
    await migrateLegacyReceipts(realRoot, scope, jobKey, projectId, promptSHA256);
    const jobs = new Map();
    for (const entry of await fs.readdir(scope, { withFileTypes:true })) {
      if (!HASH.test(entry.name)) continue;
      const directory = path.join(scope, entry.name);
      try {
        const receipt = await readReceipt(directory, entry.name);
        const { state } = receipt;
        if (state.projectId !== projectId || state.promptSHA256 !== promptSHA256 || jobKey(state.revision) !== state.jobId) {
          throw new Error('Receipt does not match this generation scope.');
        }
        jobs.set(state.jobId, receipt);
      } catch (error) { throw recoveryBlocked(directory, error); }
    }
    const pending = [...jobs.values()].filter(({ state }) => !TERMINAL_PHASES.has(state.phase));
    if (pending.length > 1) throw new Error('More than one outstanding request matches this description. Resolve the saved requests before generating again.');
    const selected = pending[0] ?? jobs.get(jobKey(revision));
    const jobId = selected?.state.jobId ?? jobKey(revision);
    const directory = path.join(scope, jobId);
    const receiptPath = path.join(directory, 'receipt.json');
    const modelPath = path.join(directory, 'model.glb');
    let legacyReceipt = selected?.state.schema === 1 ? selected.bytes : null;
    const save = async state => {
      if (legacyReceipt) {
        await archive(path.join(directory,'legacy-receipt.json'), legacyReceipt);
        legacyReceipt = null;
      }
      const receipt = compactReceipt(state);
      const bytes = receiptBytes(receipt);
      if (bytes.length > MAX_RECEIPT) throw new Error('Generation recovery receipt exceeds the supported size.');
      await publish(receiptPath, bytes);
      return receipt;
    };
    async function submit(state) {
      let requestId;
      try { requestId = await provider.submit(description); }
      catch (error) {
        if (error instanceof DefinitiveProviderError) {
          await save({ ...state, phase:'failed', failure:error.message });
          throw error;
        }
        throw new Error(`${error.message} Submission is unconfirmed; check request history before requesting another model.`);
      }
      if (!validRequestId(requestId)) throw new Error('Provider did not confirm a request ID. Submission is unconfirmed.');
      return save({ ...state, phase:'queued', requestId });
    }
    async function invalidResult(state, failure, retainedResponse) {
      const failed = await save({ ...state, phase:'invalid-result', failure, ...(retainedResponse && { retainedResponse }) });
      const retained = failed.retainedResponse ? ` Original provider response retained at ${path.join(directory, failed.retainedResponse)}.` : '';
      throw new Error(`${failed.failure}.${retained} Generate again to confirm retrying the same saved request (${failed.requestId}). No replacement request was sent.`);
    }
    let state = selected?.state;
    if (!state) {
      // Publish the initial receipt and job directory together before the paid
      // POST. An interrupted staging directory has never submitted a request.
      state = compactReceipt({ jobId, phase:'submitting', projectId, revision, promptSHA256, attempt:1 });
      const staging = await fs.mkdtemp(path.join(scope,'.new-job-'));
      await publish(path.join(staging,'receipt.json'), receiptBytes(state));
      await fs.rename(staging, directory);
      await syncDirectory(scope);
      state = await submit(state);
    } else if (state.phase === 'failed') {
      if (!Number.isSafeInteger((state.attempt ?? 1) + 1)) throw new Error('Generation retry count exceeds the supported range.');
      await archive(path.join(directory, `attempt-${state.attempt ?? 1}.json`), selected.bytes);
      const history = [...(state.attemptHistory ?? []), attemptSummary(state)];
      progress('Submitting a new request after the provider confirmed the previous rejection…');
      state = await save({ jobId, phase:'submitting', projectId, revision:state.revision, promptSHA256,
        attempt:(state.attempt ?? 1)+1, attemptHistory:history });
      state = await submit(state);
    } else if (state.phase === 'submitting') {
      if (legacyReceipt) state = await save(state);
      throw new Error('The previous submission was not confirmed. Check your fal.ai request history before requesting another model; no second request was sent.');
    } else if (state.phase === 'committed') {
      throw new Error('This model was already added. Reopen the current scene to continue editing.');
    } else {
      if (legacyReceipt) state = await save(state);
      if (state.phase === 'invalid-result') {
        const approved = await confirmRecovery?.({ jobId, requestId:state.requestId, failure:failureText(state.failure) });
        if (approved !== true) throw new Error(`The saved provider request needs recovery (${state.requestId}). Confirm retrying the same request to download it again; no new request was sent.`);
        await archive(path.join(directory, `invalid-result-${randomUUID()}.json`), receiptBytes(state));
        state = await save({ ...state, phase:'queued', failure:undefined, retainedResponse:undefined, modelSHA256:undefined });
      }
      progress('Resuming the existing provider request…');
    }
    let bytes;
    if (state.phase === 'downloaded') {
      try { bytes = await readRegular(modelPath, MAX_MODEL); }
      catch (error) { await invalidResult(state,`Recovered model is unavailable: ${error.message}`); }
      if (hash(bytes) !== state.modelSHA256) await invalidResult(state,'Recovered model integrity check failed.');
    } else {
      try {
        bytes = Buffer.from(await provider.retrieve(state.requestId, progress, async () => {
          if (!state.completedResult) state = await save({ ...state, completedResult:true });
        }));
      }
      catch (error) {
        if (error instanceof InvalidCompletedResultError) await invalidResult({ ...state, completedResult:true },error.message);
        if (error instanceof DefinitiveProviderError && (state.completedResult || state.replacementUncertain)) await invalidResult(state,error.message);
        if (error instanceof DefinitiveProviderError) await save({ ...state, phase:'failed', failure:error.message });
        throw error;
      }
      if (!bytes.length || bytes.length > MAX_MODEL) await invalidResult({ ...state, completedResult:true },'Provider model response exceeded the supported size or was empty.');
      await publish(modelPath, bytes);
      state = await save({ ...state, phase:'downloaded', modelSHA256:hash(bytes) });
    }
    // Validate with the same bounded supported-source decoder used by the
    // editable workspace before either publication path can commit it. Loading
    // the decoder module is separate from evaluating the provider's model.
    const { inspectSource } = await import('./morphivModel.mjs');
    try {
      verifyEmbeddedGlb(bytes);
      await inspectSource(bytes, { id:jobId, name:'Generated model', provenance:{ origin:'ai-generation' } });
      verifyDrawableTriangles(bytes);
    }
    catch (error) {
      const retainedResponse = `failed-model-${state.modelSHA256}.glb`;
      const failedFile = path.join(directory, retainedResponse);
      try { await fs.link(modelPath, failedFile); }
      catch (linkError) {
        if (linkError.code !== 'EEXIST' || hash(await readRegular(failedFile, MAX_MODEL)) !== state.modelSHA256) throw linkError;
      }
      await syncDirectory(directory);
      await invalidResult(state,error.message,retainedResponse);
    }
    try {
      const result = await add(bytes, { jobId, requestId:state.requestId, modelSHA256:state.modelSHA256 });
      await save({ ...state, phase:'committed', committedAgainstRevision:revision });
      return result;
    } catch (error) {
      throw new Error(`${error.message} Original generated model retained at ${modelPath}`);
    }
  } finally { activeScopes.delete(scope); }
}

module.exports = { DefinitiveProviderError, InvalidCompletedResultError, createQueueProvider, createRodinProvider, recoverableGeneration, verifyEmbeddedGlb, approvedModelUrl, readBounded };
