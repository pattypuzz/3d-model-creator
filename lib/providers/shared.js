/**
 * Shared helpers for the multi-provider layer (Electron main-process port of gen3d/providers/shared.mjs).
 *
 * SECURITY: provider API keys are NOT read from the environment here. They are passed in by the main
 * process, which decrypts them from the macOS Keychain only at call time. Keys are never logged.
 */

/**
 * The default design-critique instruction. Providers prepend this to the caller's intent so every
 * model is asked for the same kind of concrete, actionable feedback.
 * @param {string} intentText
 * @returns {string}
 */
function critiquePrompt(intentText) {
  return [
    'You are reviewing a rendered 3D asset / image.',
    'The creator intends it to look like:',
    `"${intentText || '(no intent given)'}"`,
    '',
    'Give concrete, actionable design feedback comparing what you SEE to that intent.',
    'Cover: silhouette/proportion accuracy, color & material correctness, readability at small',
    'sizes, and the single highest-impact fix. Be specific and brief (a short bulleted list).',
  ].join('\n');
}

/**
 * Strip a `data:<mime>;base64,` prefix if present, returning just the base64 payload.
 * @param {string} s
 * @returns {string}
 */
function stripDataUri(s) {
  const m = /^data:[^;]+;base64,(.*)$/s.exec(s);
  return m ? m[1] : s;
}

/**
 * A fetch with a timeout. Throws a clear error on non-2xx, including a trimmed body. The key is only
 * ever in the headers, so error bodies never leak it.
 * @param {string} url
 * @param {RequestInit} init
 * @param {string} label
 * @param {number} [timeoutMs]
 * @returns {Promise<Response>}
 */
async function fetchOk(url, init, label, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`${label}: request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw new Error(`${label}: network error — ${err instanceof Error ? err.message : err}`);
  }
  clearTimeout(timer);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${label}: HTTP ${res.status} — ${body.slice(0, 400)}`);
  }
  return res;
}

/** Detect a PNG vs JPEG buffer for the correct media_type. @param {Buffer} buf */
function imageMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return 'image/png';
}

/** Require a key argument or throw a clear, provider-specific message. */
function requireKey(apiKey, providerLabel) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error(`No ${providerLabel} key set. Open Settings and save it first.`);
  }
  return apiKey.trim();
}

module.exports = { critiquePrompt, stripDataUri, fetchOk, imageMime, requireKey };
