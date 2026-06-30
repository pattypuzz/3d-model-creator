/**
 * concept — generate a reference concept IMAGE from a text prompt, to feed fal image-to-3D.
 * Part of the pipeline: concept -> 3D -> critique -> refine.
 *
 * Keys are passed in by the caller (decrypted from the Keychain at call time) as `keys`, a map of
 * key-name -> value. A provider is only usable if its key is present.
 */
const { availableImageProviders, BY_NAME, KEY_FOR } = require('./providers/index.js');

/**
 * Generate a concept image; returns the PNG buffer + provider name.
 * @param {Object} opts
 * @param {string} opts.prompt
 * @param {string} [opts.provider]                       - 'gemini' | 'openai'; default = first available
 * @param {Record<string,string>} opts.keys             - present decrypted keys (name -> value)
 * @param {(m: string) => void} [opts.onProgress]
 * @returns {Promise<{ buffer: Buffer, provider: string }>}
 */
async function generateConcept({ prompt, provider, keys, onProgress = () => {} }) {
  const present = new Set(Object.keys(keys || {}));
  let chosen;
  if (provider) {
    const p = BY_NAME[provider];
    if (!p) throw new Error(`Unknown provider "${provider}".`);
    if (!p.canGenerateImage) throw new Error(`Provider "${provider}" cannot generate images.`);
    if (!present.has(KEY_FOR[provider])) {
      throw new Error(`Provider "${provider}" is unavailable — its API key is not set.`);
    }
    chosen = p;
  } else {
    const avail = availableImageProviders(present);
    if (avail.length === 0) {
      throw new Error('No image provider available. Set a GEMINI (Imagen) or OPENAI (gpt-image-1) key in Settings.');
    }
    chosen = avail[0];
  }
  onProgress(`Generating concept image with ${chosen.name} ...`);
  const apiKey = keys[KEY_FOR[chosen.name]];
  const buffer = await chosen.generateImage(prompt, apiKey);
  onProgress(`Got ${(buffer.length / 1024).toFixed(1)} KB image from ${chosen.name}.`);
  return { buffer, provider: chosen.name };
}

module.exports = { generateConcept };
