/**
 * Gemini provider (Google AI / generativelanguage.googleapis.com).
 *
 * Capabilities: image generation (Imagen) + vision critique (Gemini multimodal).
 * Key is passed in by the caller (decrypted from the Keychain) and sent via the `x-goog-api-key`
 * header so it never lands in a logged URL.
 *
 * Endpoints (verified 2026-06-30):
 *   - Imagen generate:  POST .../v1beta/models/<imagen-model>:predict
 *   - Vision:           POST .../v1beta/models/<gemini-model>:generateContent
 */
const { critiquePrompt, stripDataUri, fetchOk, imageMime, requireKey } = require('./shared.js');

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002';
const VISION_MODEL = process.env.GEMINI_VISION_MODEL || 'gemini-2.0-flash';

const name = 'gemini';
const canGenerateImage = true;
const canCritique = true;

/** Tolerantly find the base64 image bytes in an Imagen predict response. @param {unknown} json */
function extractImageB64(json) {
  const stack = [json];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (cur == null || typeof cur !== 'object') continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const [k, v] of Object.entries(cur)) {
      if (typeof v === 'string' && /bytesBase64Encoded|b64|imageBytes|data/i.test(k) && v.length > 256) {
        return v;
      }
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  throw new Error('gemini image: no base64 image found in Imagen response.');
}

/**
 * Generate a reference image from a text prompt.
 * @param {string} prompt
 * @param {string} apiKey
 * @returns {Promise<Buffer>} PNG buffer
 */
async function generateImage(prompt, apiKey) {
  const k = requireKey(apiKey, 'Gemini');
  const res = await fetchOk(
    `${BASE}/${IMAGE_MODEL}:predict`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k },
      body: JSON.stringify({ instances: [{ prompt }], parameters: { sampleCount: 1 } }),
    },
    'gemini image',
  );
  const json = await res.json();
  return Buffer.from(extractImageB64(json), 'base64');
}

/**
 * Vision critique of a rendered image against the stated intent.
 * @param {Buffer} pngBuffer
 * @param {string} intentText
 * @param {string} apiKey
 * @returns {Promise<{ provider: string, feedback: string }>}
 */
async function critiqueImage(pngBuffer, intentText, apiKey) {
  const k = requireKey(apiKey, 'Gemini');
  const res = await fetchOk(
    `${BASE}/${VISION_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: critiquePrompt(intentText) },
              { inline_data: { mime_type: imageMime(pngBuffer), data: stripDataUri(pngBuffer.toString('base64')) } },
            ],
          },
        ],
      }),
    },
    'gemini critique',
  );
  const json = await res.json();
  const feedback =
    json?.candidates?.[0]?.content?.parts?.map((p) => p?.text).filter(Boolean).join('\n') ??
    '(no text returned)';
  return { provider: name, feedback };
}

module.exports = { name, canGenerateImage, canCritique, generateImage, critiqueImage };
