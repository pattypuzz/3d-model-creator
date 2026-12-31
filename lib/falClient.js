/**
 * fal.ai client wrapper (Electron main process).
 *
 * Uses the official @fal-ai/client (v1.10.x). API used:
 *   - createFalClient({ credentials }) -> a per-call client scoped to ONE decrypted FAL key (no
 *     global mutation, so concurrent calls can't cross-contaminate credentials).
 *   - client.storage.upload(blob: Blob): Promise<string>  -> uploads bytes to fal storage, returns URL
 *   - client.subscribe(modelId, { input, logs, onQueueUpdate }): Promise<{ data, requestId }>
 *     -> submits to the queue, polls to COMPLETED, and returns the result. We read the GLB url from
 *        result.data with the tolerant extractor.
 *
 * WHY UPLOAD FIRST (the bug this fixes): fal's image-to-3D models do NOT accept a `data:` URI image
 * input. The job COMPLETES, but fetching the result fails with HTTP 422 `file_download_error` because
 * fal tries to "download" the data URI as a file. So for an image source we decode the data URI into a
 * Blob and upload it to fal storage, then pass the returned hosted URL as the image input.
 *
 * SECURITY: the fal API key is passed in as an argument (decrypted from the macOS Keychain at call
 * time). It is never read from process.env here, never written to disk, and never logged.
 */
const { createFalClient } = require('@fal-ai/client');
const { createQueueProvider, approvedModelUrl, readBounded, verifyEmbeddedGlb } = require('./morphivGeneration.js');

const { MODELS } = require('./falModels.js');

/** mime -> default extension, for naming the uploaded blob (cosmetic; fal keys off the blob type). */
const EXT_FOR_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * Decode a `data:<mime>;base64,<payload>` URI into { mime, buffer }. Throws on a non-data URI so we
 * never silently pass a bad value through to fal.
 * @param {string} dataUri
 * @returns {{ mime: string, buffer: Buffer }}
 */
function decodeDataUri(dataUri) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUri);
  if (!m) {
    throw new Error('Expected a base64 data: URI for the image input.');
  }
  return { mime: m[1], buffer: Buffer.from(m[2], 'base64') };
}

/**
 * Upload an image (given as a data: URI) to fal storage and return its hosted URL.
 * @param {ReturnType<typeof createFalClient>} client
 * @param {string} dataUri
 * @param {(msg: string) => void} onProgress
 * @returns {Promise<string>}
 */
async function uploadImageToFal(client, dataUri, onProgress) {
  const { mime, buffer } = decodeDataUri(dataUri);
  const ext = EXT_FOR_MIME[mime] || 'png';
  // Blob is available in the Electron/Node 18+ main process.
  const blob = new Blob([buffer], { type: mime });
  // A name helps fal infer the file; not strictly required.
  if (typeof blob.name === 'undefined') {
    try {
      Object.defineProperty(blob, 'name', { value: `input.${ext}`, configurable: true });
    } catch {
      /* non-fatal — name is cosmetic */
    }
  }
  onProgress(`Uploading image (${(buffer.length / 1024).toFixed(1)} KB) to fal storage ...`);
  const url = await client.storage.upload(blob);
  onProgress('Image uploaded to fal storage.');
  return url;
}

/**
 * Run a full generation against fal and return the GLB download URL + raw result.
 *
 * @param {Object} opts
 * @param {string} opts.modelKey                 - 'tripo' | 'rodin' | 'hunyuan'
 * @param {{ kind:'image'|'prompt', value:string }} opts.source
 *        - kind:'image'  -> value is a data: URI (we upload it to fal storage first)
 *        - kind:'prompt' -> value is the prompt text (no upload needed)
 * @param {string} opts.falKey                   - decrypted key, supplied by the caller
 * @param {(msg: string) => void} [opts.onProgress]
 * @returns {Promise<{ glbUrl: string, falResult: Record<string, unknown> }>}
 */
async function generate({ modelKey, source, falKey, onProgress = () => {} }) {
  const adapter = MODELS[modelKey];
  if (!adapter) {
    throw new Error(`Unknown model "${modelKey}". Valid models: ${Object.keys(MODELS).join(', ')}`);
  }
  if (!falKey || !falKey.trim()) {
    throw new Error('No fal key set. Open Settings and save your FAL key first.');
  }

  // Per-call client scoped to this decrypted key (no global fal.config mutation).
  const client = createFalClient({ credentials: falKey.trim() });

  // For an image source, upload to fal storage and swap in the hosted URL. fal rejects data: URIs.
  let effectiveSource = source;
  if (source.kind === 'image') {
    const hostedUrl = await uploadImageToFal(client, source.value, onProgress);
    effectiveSource = { kind: 'image', value: hostedUrl };
  }

  const input = adapter.buildInput(effectiveSource);

  onProgress(`Submitting to fal: ${adapter.modelId} ...`);
  let result;
  try {
    result = await client.subscribe(adapter.modelId, {
      input,
      logs: true,
      onQueueUpdate: (update) => {
        if (!update || !update.status) return;
        if (update.status === 'IN_QUEUE') {
          onProgress(`In queue (position ${update.queue_position ?? '?'}) ...`);
        } else if (update.status === 'IN_PROGRESS') {
          onProgress('In progress ...');
        } else {
          onProgress(`Status: ${update.status} ...`);
        }
      },
    });
  } catch (err) {
    // Surface fal's structured error body when present (ApiError carries .body / .status).
    const detail =
      err && typeof err === 'object'
        ? err.body
          ? `${err.message ?? 'fal error'} — ${JSON.stringify(err.body).slice(0, 400)}`
          : err.message ?? String(err)
        : String(err);
    throw new Error(`fal generation failed: ${detail}`);
  }

  const falResult = (result && result.data) || {};
  const glbUrl = adapter.extractGlbUrl(falResult);
  onProgress('Got mesh URL from fal.');
  return { glbUrl, falResult };
}

/**
 * Download a (binary) URL into a Buffer.
 * @param {string} url
 * @returns {Promise<Buffer>}
 */
async function downloadToBuffer(url) {
  const res = await fetch(approvedModelUrl(url), { redirect: 'error', signal: AbortSignal.timeout(180_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Model download failed (HTTP ${res.status}).`);
  }
  return verifyEmbeddedGlb(await readBounded(res, 256 * 1024 * 1024));
}

function recoverableProvider(modelKey, source, falKey, onProgress = () => {}) {
  const adapter = MODELS[modelKey];
  if (!adapter) throw new Error('Unknown 3D generation model.');
  if (source.kind !== 'image' && (modelKey !== 'rodin' || source.kind !== 'prompt')) {
    throw new Error('Choose an image for this provider.');
  }
  return createQueueProvider(falKey, adapter.modelId, async () => {
    let input = source;
    if (source.kind === 'image') {
      const client = createFalClient({ credentials: falKey.trim() });
      input = { kind: 'image', value: await uploadImageToFal(client, source.value, onProgress) };
    }
    const body = adapter.buildInput(input);
    if (modelKey === 'rodin') body.material = 'PBR';
    return body;
  }, result => {
    try { return adapter.extractGlbUrl(result); }
    catch { throw new Error('Provider did not return a supported GLB result.'); }
  });
}

module.exports = { generate, downloadToBuffer, decodeDataUri, recoverableProvider };
