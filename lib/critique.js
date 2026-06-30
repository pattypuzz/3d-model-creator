/**
 * critique — send a rendered image + the intended look to EVERY available vision provider and return
 * each one's design feedback (a multi-model design review). Part of the pipeline:
 * concept -> 3D -> critique -> refine.
 *
 * Keys are passed in by the caller (decrypted from the Keychain at call time) as `keys`, a map of
 * key-name -> value. A provider is only attempted if its key is present.
 */
const { availableCritiqueProviders, KEY_FOR } = require('./providers/index.js');

/**
 * Run critique across every available provider. Returns one entry per provider attempted; a provider
 * that errors returns its error string as feedback so one failure doesn't sink the rest.
 * @param {Object} opts
 * @param {Buffer} opts.buffer
 * @param {string} opts.intent
 * @param {Record<string,string>} opts.keys             - present decrypted keys (name -> value)
 * @param {(m: string) => void} [opts.onProgress]
 * @returns {Promise<Array<{ provider: string, feedback: string, ok: boolean }>>}
 */
async function critiqueAll({ buffer, intent, keys, onProgress = () => {} }) {
  const present = new Set(Object.keys(keys || {}));
  const providers = availableCritiqueProviders(present);
  if (providers.length === 0) {
    throw new Error('No critique provider available. Set a GEMINI, OPENAI, or ANTHROPIC key in Settings.');
  }

  const results = await Promise.all(
    providers.map(async (p) => {
      onProgress(`Asking ${p.name} ...`);
      try {
        const apiKey = keys[KEY_FOR[p.name]];
        const r = await p.critiqueImage(buffer, intent, apiKey);
        return { provider: r.provider, feedback: r.feedback, ok: true };
      } catch (err) {
        return { provider: p.name, feedback: String(err instanceof Error ? err.message : err), ok: false };
      }
    }),
  );
  return results;
}

module.exports = { critiqueAll };
