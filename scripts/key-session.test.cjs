const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

test('weak OS storage is denied; explicit session key is usable without persisting it', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-key-session-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const originalLoad = Module._load;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => { Module._load = originalLoad; Object.defineProperty(process, 'platform', platform); });
  let backend = 'basic_text';
  let encryptions = 0;
  let probes = 0;
  let decryptions = 0;
  let storageAccesses = 0;
  let throwOnAccess = true;
  let mockKeychain = false;
  Object.defineProperty(process, 'platform', { ...platform, value:'linux' });
  Module._load = function(request, ...args) {
    if (request === 'electron') return {
      app:{ getPath:() => root, commandLine:{hasSwitch:name=>name==='use-mock-keychain'&&mockKeychain} }, get safeStorage() {
        storageAccesses++;
        if (throwOnAccess) throw new Error('Fixture forbids Keychain access');
        return {
          isEncryptionAvailable:() => { probes++; return true; }, getSelectedStorageBackend:() => backend,
          encryptString:() => { encryptions++; return Buffer.from('fixture-cipher'); },
          decryptString:() => { decryptions++; return 'fixture-persisted-key'; },
        };
      },
    };
    return originalLoad.call(this, request, ...args);
  };
  const store = require('../lib/keyStore');
  assert.equal(store.status().encryptionAvailable, null);
  assert.ok(store.status().keys.every(key => !key.set));
  store.setSessionKey('FAL', 'fixture-session-123456');
  assert.equal(store.status().keys[0].sessionOnly, true);
  assert.equal(store.getKey('FAL'),'fixture-session-123456');
  assert.deepEqual([storageAccesses,probes,encryptions,decryptions],[0,0,0,0]);
  store.clearKey('FAL');
  mockKeychain = true;
  assert.throws(() => store.setKey('FAL','fixture-key'), /unavailable/);
  assert.deepEqual([storageAccesses,probes,encryptions,decryptions],[0,0,0,0]);
  mockKeychain = false;
  assert.throws(() => store.setKey('FAL','fixture-key'), /unavailable/);
  assert.equal(fs.existsSync(store.storePath()), false);
  assert.deepEqual([probes,encryptions,decryptions],[0,0,0]);
  throwOnAccess = false;
  assert.equal(store.isEncryptionAvailable(), false);
  assert.throws(() => store.setKey('FAL', 'fixture-key'), /unavailable/);
  assert.equal(encryptions, 0);
  store.setSessionKey('FAL', 'fixture-session-123456');
  assert.equal(store.getKey('FAL'), 'fixture-session-123456');
  const entry = store.status().keys.find(k => k.name === 'FAL');
  assert.equal(entry.sessionOnly, true);
  assert.equal(entry.set, true);
  assert.ok(!JSON.stringify(entry).includes('fixture-session-123456'));
  assert.equal(fs.existsSync(store.storePath()), false);
  store.clearKey('FAL');
  assert.equal(store.getKey('FAL'), undefined);
  assert.equal(fs.existsSync(store.storePath()), false);
  backend = 'gnome_libsecret';
  assert.equal(store.isEncryptionAvailable(), true);
  store.setSessionKey('FAL', 'fixture-session-123456');
  store.setKey('FAL', 'fixture-persisted-key');
  const beforeStatus = [storageAccesses,probes,encryptions,decryptions];
  throwOnAccess = true;
  const savedStatus = store.status();
  assert.equal(savedStatus.keys[0].sessionOnly, false);
  assert.equal(savedStatus.keys[0].set, true);
  assert.equal(savedStatus.keys[0].masked, '(saved securely)');
  assert.deepEqual([storageAccesses,probes,encryptions,decryptions], beforeStatus);
  delete require.cache[require.resolve('../lib/keyStore')];
  const reloaded = require('../lib/keyStore');
  assert.equal(reloaded.status().encryptionAvailable, null);
  assert.equal(reloaded.status().keys[0].set, true);
  assert.deepEqual([storageAccesses,probes,encryptions,decryptions], beforeStatus);
  throwOnAccess = false;
  assert.equal(store.getKey('FAL'), 'fixture-persisted-key');
  assert.equal(encryptions, 1);
  assert.ok(!fs.readFileSync(store.storePath(),'utf8').includes('fixture-persisted-key'));
  const persisted = fs.readFileSync(store.storePath());
  backend = 'basic_text';
  store.setSessionKey('FAL', 'new-fixture-session');
  store.clearKey('FAL');
  assert.deepEqual(fs.readFileSync(store.storePath()), persisted);
  backend = 'gnome_libsecret';
  assert.equal(store.getKey('FAL'), 'fixture-persisted-key');
});
