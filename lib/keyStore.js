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
 *     to persist and report `encryptionAvailable: false` so the UI can warn loudly.
 *
 * Valid key names: FAL, GEMINI, OPENAI, ANTHROPIC.
 */
const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const VALID_NAMES = ['FAL', 'GEMINI', 'OPENAI', 'ANTHROPIC'];
const sessionKeys = new Map();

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
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
    if (process.platform === 'linux') {
      return ['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(safeStorage.getSelectedStorageBackend());
    }
    return true;
  } catch {
    return false;
  }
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
  const cipher = safeStorage.encryptString(value.trim()); // Buffer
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
    return safeStorage.decryptString(Buffer.from(b64, 'base64'));
  } catch {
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
 * Mask a key for display — first 3 + last 4 chars, never the middle. Only ever called on a decrypted
 * value that we already hold in memory for a status read; the masked string is all the UI sees.
 * @param {string} value
 * @returns {string}
 */
function mask(value) {
  if (!value) return '';
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 3)}••••${value.slice(-4)}`;
}

/**
 * Status for the Settings UI: for each valid name, whether it is set and a masked hint. NEVER returns
 * a full key value.
 * @returns {{ encryptionAvailable: boolean, keys: Array<{ name: string, set: boolean, masked: string }> }}
 */
function status() {
  const encryptionAvailable = isEncryptionAvailable();
  const present = presentNames();
  const keys = VALID_NAMES.map((name) => {
    const set = present.has(name);
    const sessionOnly = sessionKeys.has(name);
    let masked = '';
    if (sessionOnly) {
      masked = mask(sessionKeys.get(name));
    } else if (set && encryptionAvailable) {
      const v = getKey(name);
      masked = v ? mask(v) : '(stored, cannot decrypt)';
    } else if (set && !encryptionAvailable) {
      masked = '(stored, cannot decrypt)';
    }
    return { name, set, masked, sessionOnly };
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
