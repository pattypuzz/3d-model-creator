/**
 * fal.ai queue-API client (Electron main-process port of HELM's gen3d/falClient.mjs).
 *
 * SECURITY: the fal API key is passed in as an argument (the main process decrypts it from the macOS
 * Keychain only at call time). It is never read from process.env here, never written to disk, and
 * never logged.
 *
 * Queue flow (https://docs.fal.ai/model-endpoints/queue):
 *   1. POST https://queue.fal.run/<modelId>  -> { status_url, response_url, ... }
 *   2. poll GET <status_url> until { status: "COMPLETED" }
 *   3. GET <response_url>                     -> the model result JSON
 */
const { MODELS } = require('./falModels.js');

const QUEUE_BASE = 'https://queue.fal.run';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run a full generation against fal's queue API and return the GLB download URL + raw result.
 *
 * @param {Object} opts
 * @param {string} opts.modelKey                 - 'tripo' | 'rodin' | 'hunyuan'
 * @param {{ kind:'image'|'prompt', value:string }} opts.source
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

  const body = adapter.buildInput(source);
  const authHeader = { Authorization: `Key ${falKey.trim()}` };

  onProgress(`Submitting to fal queue: ${adapter.modelId} ...`);
  const submitRes = await fetch(`${QUEUE_BASE}/${adapter.modelId}`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!submitRes.ok) {
    const text = await submitRes.text().catch(() => '');
    throw new Error(`fal submit failed (HTTP ${submitRes.status}): ${text.slice(0, 500)}`);
  }
  const queued = await submitRes.json();
  const statusUrl = queued.status_url;
  const responseUrl = queued.response_url;
  if (!statusUrl || !responseUrl) {
    throw new Error(`fal did not return status_url/response_url: ${JSON.stringify(queued).slice(0, 400)}`);
  }
  onProgress(`Queued (request ${queued.request_id ?? '?'}). Polling for completion ...`);

  const startedAt = Date.now();
  const TIMEOUT_MS = 10 * 60 * 1000; // 10 min — image-to-3d is usually well under a minute
  for (;;) {
    if (Date.now() - startedAt > TIMEOUT_MS) {
      throw new Error('fal generation timed out after 10 minutes.');
    }
    await sleep(2500);
    const stRes = await fetch(statusUrl, { headers: authHeader });
    if (!stRes.ok) {
      const text = await stRes.text().catch(() => '');
      throw new Error(`fal status check failed (HTTP ${stRes.status}): ${text.slice(0, 400)}`);
    }
    const st = await stRes.json();
    if (st.status === 'COMPLETED') {
      onProgress('Generation COMPLETED. Fetching result ...');
      break;
    }
    if (st.status === 'IN_QUEUE') {
      onProgress(`In queue (position ${st.queue_position ?? '?'}) ...`);
    } else {
      onProgress(`Status: ${st.status ?? 'unknown'} ...`);
    }
  }

  const resRes = await fetch(responseUrl, { headers: authHeader });
  if (!resRes.ok) {
    const text = await resRes.text().catch(() => '');
    throw new Error(`fal result fetch failed (HTTP ${resRes.status}): ${text.slice(0, 400)}`);
  }
  const falResult = await resRes.json();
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
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) for ${url}`);
  const arr = await res.arrayBuffer();
  return Buffer.from(arr);
}

module.exports = { generate, downloadToBuffer };
