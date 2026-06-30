/**
 * OpenAI provider.
 *
 * Capabilities: image generation (gpt-image-1) + vision critique (gpt-4o).
 * Key is passed in by the caller (decrypted from the Keychain) and sent via `Authorization: Bearer`.
 *
 * Endpoints (verified 2026-06-30):
 *   - Image:  POST https://api.openai.com/v1/images/generations  (gpt-image-1 returns b64_json)
 *   - Vision: POST https://api.openai.com/v1/chat/completions     (gpt-4o, image_url data URI)
 */
const { critiquePrompt, stripDataUri, fetchOk, imageMime, requireKey } = require('./shared.js');

const IMAGE_URL = 'https://api.openai.com/v1/images/generations';
const CHAT_URL = 'https://api.openai.com/v1/chat/completions';
const IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1';
const VISION_MODEL = process.env.OPENAI_VISION_MODEL || 'gpt-4o';

const name = 'openai';
const canGenerateImage = true;
const canCritique = true;

/**
 * Generate a reference image from a text prompt.
 * @param {string} prompt
 * @param {string} apiKey
 * @returns {Promise<Buffer>} PNG buffer
 */
async function generateImage(prompt, apiKey) {
  const k = requireKey(apiKey, 'OpenAI');
  const res = await fetchOk(
    IMAGE_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
      body: JSON.stringify({ model: IMAGE_MODEL, prompt, size: '1024x1024', n: 1 }),
    },
    'openai image',
  );
  const json = await res.json();
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) throw new Error(`openai image: no b64_json in response — ${JSON.stringify(json).slice(0, 300)}`);
  return Buffer.from(b64, 'base64');
}

/**
 * Vision critique of a rendered image against the stated intent.
 * @param {Buffer} pngBuffer
 * @param {string} intentText
 * @param {string} apiKey
 * @returns {Promise<{ provider: string, feedback: string }>}
 */
async function critiqueImage(pngBuffer, intentText, apiKey) {
  const k = requireKey(apiKey, 'OpenAI');
  const dataUri = `data:${imageMime(pngBuffer)};base64,${stripDataUri(pngBuffer.toString('base64'))}`;
  const res = await fetchOk(
    CHAT_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
      body: JSON.stringify({
        model: VISION_MODEL,
        max_tokens: 700,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: critiquePrompt(intentText) },
              { type: 'image_url', image_url: { url: dataUri } },
            ],
          },
        ],
      }),
    },
    'openai critique',
  );
  const json = await res.json();
  const feedback = json?.choices?.[0]?.message?.content ?? '(no text returned)';
  return { provider: name, feedback };
}

module.exports = { name, canGenerateImage, canCritique, generateImage, critiqueImage };
