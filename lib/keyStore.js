/**
 * keyStore — encrypted API-key storage backed by Electron `safeStorage` (macOS Keychain).
 *
 * SECURITY MODEL (the whole point of this app):
 *   - Keys are entered ONCE in the in-app Settings screen.
 *   - safeStorage.encryptString(value) -> we store the ciphertext (base64) in
 *     `<userData>/keys.enc`, a JSON map of { name -> base64(encrypted) }.
 *   - We decrypt with safeStorage.decryptString ONLY in-memory, at the moment of an API call.
 *   - A plaintext key is NEVER written to disk and NEVER logged.
 *   - If safeStorage.isEncryptionAvailable() is false, we DO NOT silently store plaintext. We refuse
 *     to persist. Status reports the last explicit check, or null while untested.
 *
 * Valid key names: FAL, GEMINI, OPENAI, ANTHROPIC.
 */
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const VALID_NAMES = ['FAL', 'GEMINI', 'OPENAI', 'ANTHROPIC'];
const sessionKeys = new Map();
// Unknown until the user explicitly saves a key or calls a provider.
let encryptionAvailable = null;

function storePath() {
  return path.join(app.getPath('userData'), 'keys.enc');
}

/** Load the on-disk { name -> base64(ciphertext) } map (or {} if absent/corrupt). */
function loadRaw() {
  try {
    const txt = fs.readFileSync(storePath(), 'utf8');
    const obj = JSON.parse(txt);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

/** Persist the { name -> base64(ciphertext) } map with locked-down file perms. */
function saveRaw(map) {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(map, null, 2), { mode: 0o600 });
  // Best-effort tighten perms even if the file already existed.
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* non-fatal */
  }
}

function isEncryptionAvailable() {
  // Chromium's mock keychain is for isolated UI tests. Never encrypt credentials
  // or decrypt a stored key when launch flags select that test backend.
  if (app.commandLine?.hasSwitch('use-mock-keychain')) {
    encryptionAvailable = false;
    return false;
  }
  try {
    const { safeStorage } = require('electron');
    encryptionAvailable = safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' ||
      ['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(safeStorage.getSelectedStorageBackend()));
  } catch {
    encryptionAvailable = false;
  }
  return encryptionAvailable;
}

function assertValidName(name) {
  if (!VALID_NAMES.includes(name)) {
    throw new Error(`Unknown key name "${name}". Valid: ${VALID_NAMES.join(', ')}`);
  }
}

/**
 * Encrypt + persist a single key. Throws if encryption is unavailable (we refuse plaintext).
 * @param {string} name
 * @param {string} value
 */
function setKey(name, value) {
  assertValidName(name);
  if (!value || !value.trim()) throw new Error('Empty value — nothing to store.');
  if (!isEncryptionAvailable()) {
    throw new Error(
      'OS encryption (Keychain) is unavailable on this machine, so keys cannot be stored securely. ' +
        'Refusing to write a plaintext key.',
    );
  }
  const map = loadRaw();
  let cipher;
  try { cipher = require('electron').safeStorage.encryptString(value.trim()); }
  catch { encryptionAvailable = false; throw new Error('Could not store the key securely. Retry or choose Use for session.'); }
  map[name] = cipher.toString('base64');
  saveRaw(map);
  sessionKeys.delete(name);
}

/** Explicit session-only use when secure persistence is unavailable. */
function setSessionKey(name, value) {
  assertValidName(name);
  if (typeof value !== 'string' || !value.trim()) throw new Error('Enter an API key.');
  sessionKeys.set(name, value.trim());
}

/** Remove a single stored key. @param {string} name */
function clearKey(name) {
  assertValidName(name);
  if (sessionKeys.delete(name)) return;
  const map = loadRaw();
  if (name in map) {
    delete map[name];
    saveRaw(map);
  }
}

/**
 * Decrypt ONE key into memory. Returns undefined if not stored or undecryptable. Never logs.
 * @param {string} name
 * @returns {string | undefined}
 */
function getKey(name) {
  assertValidName(name);
  if (sessionKeys.has(name)) return sessionKeys.get(name);
  const map = loadRaw();
  const b64 = map[name];
  if (!b64) return undefined;
  if (!isEncryptionAvailable()) return undefined;
  try {
    return require('electron').safeStorage.decryptString(Buffer.from(b64, 'base64'));
  } catch {
    encryptionAvailable = false;
    return undefined;
  }
}

/**
 * Decrypt every stored, decryptable key into an in-memory map { name -> value }. Used right before an
 * API call and then discarded. Never persisted, never logged.
 * @param {string[]} [names]  - restrict to these names; default all valid names
 * @returns {Record<string,string>}
 */
function getKeys(names = VALID_NAMES) {
  const out = {};
  for (const name of names) {
    const v = getKey(name);
    if (v) out[name] = v;
  }
  return out;
}

/** Names that currently have a stored key (regardless of decryptability). @returns {Set<string>} */
function presentNames() {
  const map = loadRaw();
  return new Set(VALID_NAMES.filter((n) => sessionKeys.has(n) || Boolean(map[n])));
}

/**
 * Mask a session key for display — first 3 + last 4 chars, never the middle.
 * Loading Settings never decrypts saved keys.
 * @param {string} value
 * @returns {string}
 */
function mask(value) {
  if (!value) return '';
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 3)}••••${value.slice(-4)}`;
}

/** Settings reads only file presence and in-memory session hints. Secure storage
 * may require a macOS user prompt, so probe and decrypt exclusively during
 * explicit secure saves and provider operations.
 */
function status() {
  const stored = loadRaw();
  const keys = VALID_NAMES.map(name => {
    const sessionOnly = sessionKeys.has(name);
    const persisted = Boolean(stored[name]);
    return { name, set: sessionOnly || persisted, sessionOnly,
      masked: sessionOnly ? mask(sessionKeys.get(name)) : persisted ? '(saved securely)' : '' };
  });
  return { encryptionAvailable, keys };
}

module.exports = {
  VALID_NAMES,
  isEncryptionAvailable,
  setKey,
  setSessionKey,
  clearKey,
  getKey,
  getKeys,
  presentNames,
  status,
  storePath,
};
