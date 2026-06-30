/**
 * Provider registry for the multi-provider layer.
 *
 * Availability is decided by which decrypted keys the caller passes in (a Set of present key names),
 * NOT by process.env. Nothing here holds or logs a key.
 *
 * Key-name convention (matches the Keychain store): FAL, GEMINI, OPENAI, ANTHROPIC.
 */
const gemini = require('./gemini.js');
const openai = require('./openai.js');
const anthropic = require('./anthropic.js');

/** All providers, in a stable order. */
const PROVIDERS = [gemini, openai, anthropic];

/** Map provider name -> module. */
const BY_NAME = Object.fromEntries(PROVIDERS.map((p) => [p.name, p]));

/** Map provider name -> the key name it needs in the store. */
const KEY_FOR = { gemini: 'GEMINI', openai: 'OPENAI', anthropic: 'ANTHROPIC' };

/**
 * Image-generation providers usable for the given set of present key names.
 * @param {Set<string>} presentKeys  - e.g. new Set(['GEMINI','FAL'])
 */
function availableImageProviders(presentKeys) {
  return PROVIDERS.filter((p) => p.canGenerateImage && presentKeys.has(KEY_FOR[p.name]));
}

/**
 * Vision-critique providers usable for the given set of present key names.
 * @param {Set<string>} presentKeys
 */
function availableCritiqueProviders(presentKeys) {
  return PROVIDERS.filter((p) => p.canCritique && presentKeys.has(KEY_FOR[p.name]));
}

module.exports = { PROVIDERS, BY_NAME, KEY_FOR, availableImageProviders, availableCritiqueProviders };
