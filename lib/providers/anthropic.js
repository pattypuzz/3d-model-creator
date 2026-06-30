/**
 * Anthropic (Claude) provider.
 *
 * Capabilities: vision critique ONLY. Anthropic does NOT generate images, so canGenerateImage is
 * false and generateImage is intentionally absent.
 * Key is passed in by the caller (decrypted from the Keychain) and sent via `x-api-key`.
 *
 * Endpoint (verified 2026-06-30):
 *   - Vision: POST https://api.anthropic.com/v1/messages (anthropic-version: 2023-06-01)
 */
const { critiquePrompt, stripDataUri, fetchOk, imageMime, requireKey } = require('./shared.js');

const URL_MESSAGES = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const VISION_MODEL = process.env.ANTHROPIC_VISION_MODEL || 'claude-opus-4-5';

const name = 'anthropic';
const canGenerateImage = false; // Claude does not generate images
const canCritique = true;

/**
 * Vision critique of a rendered image against the stated intent.
 * @param {Buffer} pngBuffer
 * @param {string} intentText
 * @param {string} apiKey
 * @returns {Promise<{ provider: string, feedback: string }>}
 */
async function critiqueImage(pngBuffer, intentText, apiKey) {
  const k = requireKey(apiKey, 'Anthropic');
  const res = await fetchOk(
    URL_MESSAGES,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': k,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: VISION_MODEL,
        max_tokens: 700,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: imageMime(pngBuffer),
                  data: stripDataUri(pngBuffer.toString('base64')),
                },
              },
              { type: 'text', text: critiquePrompt(intentText) },
            ],
          },
        ],
      }),
    },
    'anthropic critique',
  );
  const json = await res.json();
  const feedback =
    json?.content?.map((c) => (c?.type === 'text' ? c.text : '')).filter(Boolean).join('\n') ??
    '(no text returned)';
  return { provider: name, feedback };
}

module.exports = { name, canGenerateImage, canCritique, critiqueImage };
