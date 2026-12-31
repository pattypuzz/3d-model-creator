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
  Object.defineProperty(process, 'platform', { ...platform, value:'linux' });
  Module._load = function(request, ...args) {
    if (request === 'electron') return {
      app:{ getPath:() => root }, safeStorage:{
        isEncryptionAvailable:() => true, getSelectedStorageBackend:() => backend,
        encryptString:() => { encryptions++; return Buffer.from('fixture-cipher'); },
        decryptString:() => 'fixture-persisted-key',
      },
    };
    return originalLoad.call(this, request, ...args);
  };
  const store = require('../lib/keyStore');
  Module._load = originalLoad;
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
  assert.equal(store.status().keys[0].sessionOnly, false);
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
