const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { gzipSync } = zlib;
const { createPrototype, choosePackingProfile, validateArchiveGlb, loadPrototype, openPrototypeSnapshot, restoreRepresentation, prototypeStats, selectAssembly, reviseAssembly } = require('../lib/assetPrototype');

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function glb(document, bin, unknown = false) {
  const json = Buffer.from(JSON.stringify(document));
  const alignedJson = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
  json.copy(alignedJson);
  const chunk = (data, type) => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(data.length);
    header.writeUInt32LE(type, 4);
    return Buffer.concat([header, data]);
  };
  const chunks = [chunk(alignedJson, 0x4e4f534a), chunk(bin, 0x004e4942)];
  if (unknown) chunks.push(chunk(Buffer.from([0xab, 0xcd, 0xef, 0x12]), 0x11223344));
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + chunks.reduce((sum, bytes) => sum + bytes.length, 0), 8);
  return Buffer.concat([header, ...chunks]);
}

function fixture(stage = 'spring') {
  const document = { asset: { version: '2.0' }, buffers: [{ byteLength: 1025 }],
    bufferViews: [
      { buffer: 0, byteOffset: 8, byteLength: 512 },
      { buffer: 0, byteOffset: 524, byteLength: 496 },
      { buffer: 0, byteOffset: 8, byteLength: 512 }
    ], extras: { stage } };
  const bin = Buffer.alloc(1028, 0x3b);
  bin.fill(0x2e, 8, 520);
  bin.fill(stage === 'spring' ? 0x12 : 0x17, 524, 1020);
  bin.fill(0, 1025);
  return glb(document, bin, true);
}

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-prototype-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  return directory;
}

function spec(representations) { return { assetId: 'stable-plant-id', name: 'Plant', representations }; }
function model(id, bytes, extra = {}) { return { id, state: id, format: 'glb', bytes, ...extra }; }

// Fixtures deliberately include padding, a gap, an unknown chunk, duplicate full-view aliases,
// and separately sourced opaque representations. Restoration must preserve every byte.
test('canonical package deduplicates exact views across stages and restores all standard bytes', t => {
  const origin = temporary(t);
  const spring = fixture();
  const winter = fixture('winter');
  const png = Buffer.from('original PNG bytes are treated opaquely');
  const usdz = Buffer.from('original USDZ bytes are treated opaquely');
  const input = spec([
    model('spring', spring, { role: 'original', hold: 'none', evidence: { source: { kind: 'user-file' } } }),
    model('winter', winter, { role: 'draft-visual', hold: { status: 'held', reason: 'Age evidence missing' },
      evidence: { quality: { status: 'draft' }, semanticProvenance: { status: 'unverified' } } }),
    { id: 'ar', role: 'ar', state: 'spring', format: 'usdz', bytes: usdz },
    { id: 'cutout', state: 'spring', format: 'png', bytes: png }
  ]);
  const manifest = createPrototype(path.join(origin, 'one'), input);
  const again = createPrototype(path.join(origin, 'two'), input);
  const first = path.join(origin, 'one');
  assert.equal(manifest.revision, again.revision);
  assert.deepEqual(fs.readFileSync(path.join(first, 'manifest.json')), fs.readFileSync(path.join(origin, 'two', 'manifest.json')));
  assert.deepEqual(loadPrototype(first).representations, manifest.representations);
  for (const rep of input.representations) assert.deepEqual(restoreRepresentation(first, rep.id), rep.bytes);
  assert.deepEqual(manifest.representations[1].hold, { status: 'held', reason: 'Age evidence missing' });
  assert.equal(manifest.representations[1].role, 'draft-visual');
  assert.equal(manifest.representations[0].evidence.semanticProvenance, 'unknown');
  assert.equal(manifest.representations[0].evidence.source.kind, 'user-file');
  assert.equal(manifest.representations[0].sha256, sha256(spring));
  const stableViewHash = sha256(Buffer.alloc(512, 0x2e));
  assert.equal(manifest.representations[0].chunks.filter(chunk => chunk.hash === stableViewHash).length, 1);
  assert.equal(manifest.representations[1].chunks.filter(chunk => chunk.hash === stableViewHash).length, 1);
  assert.equal(manifest.blobs[stableViewHash].codec, 'gzip');
  assert.ok(prototypeStats(first).uniqueRawBytes < prototypeStats(first).rawBytes);
  assert.ok(prototypeStats(first).encodedBytes < prototypeStats(first).uniqueRawBytes);
  const revised = createPrototype(path.join(origin, 'revised'), spec([model('spring', spring)]), { compress: false });
  assert.equal(revised.assetId, manifest.assetId);
  assert.notEqual(revised.revision, manifest.revision);
  assert.ok(Object.values(revised.blobs).every(blob => blob.codec === 'identity'));
});

test('rejects duplicates, malformed ranges, unsupported references, and destination overwrite', t => {
  const root = temporary(t);
  const valid = fixture();
  const invalid = (views, buffers = [{ byteLength: 12 }]) => glb({ asset: { version: '2.0' }, buffers, bufferViews: views }, Buffer.alloc(12));
  assert.throws(() => createPrototype(path.join(root, 'dup'), spec([model('a', valid), model('a', valid)])), /duplicate/);
  assert.throws(() => createPrototype(path.join(root, 'outside'), spec([model('a', invalid([{ buffer: 0, byteOffset: 4, byteLength: 9 }]))])), /range/);
  assert.throws(() => createPrototype(path.join(root, 'negative'), spec([model('a', invalid([{ buffer: 0, byteOffset: -1, byteLength: 2 }]))])), /range/);
  assert.throws(() => createPrototype(path.join(root, 'bad-hold'), spec([model('a', valid, { hold: {} })])), /hold/);
  assert.throws(() => createPrototype(path.join(root, 'empty-hold'), spec([model('a', valid, { hold: ' ' })])), /hold/);
  assert.throws(() => createPrototype(path.join(root, 'external'), spec([model('a', invalid([], [{ uri: '../external.bin', byteLength: 12 }]))])), /external/);
  assert.throws(() => createPrototype(path.join(root, 'truncated'), spec([model('a', valid.subarray(0, -1))])), /header/);
  assert.deepEqual(fs.readdirSync(root), []);
  const directory = path.join(root, 'existing');
  createPrototype(directory, spec([model('a', valid)]));
  assert.throws(() => createPrototype(directory, spec([model('b', valid)])), /empty/);
  assert.deepEqual(restoreRepresentation(directory, 'a'), valid);
});

test('encoded tampering, manifest tampering and symlink paths fail closed', t => {
  const root = temporary(t);
  const fresh = (name) => {
    const directory = path.join(root, name);
    const manifest = createPrototype(directory, spec([model('a', fixture())]));
    return { directory, manifest };
  };
  const tampered = fresh('blob');
  const hash = tampered.manifest.representations[0].chunks[0].hash;
  const blobFile = path.join(tampered.directory, 'blobs', hash);
  const bytes = fs.readFileSync(blobFile);
  bytes[0] ^= 1;
  fs.writeFileSync(blobFile, bytes);
  assert.throws(() => restoreRepresentation(tampered.directory, 'a'), /hash mismatch/);
  const renamed = fresh('manifest');
  const manifestFile = path.join(renamed.directory, 'manifest.json');
  fs.writeFileSync(manifestFile, fs.readFileSync(manifestFile, 'utf8').replace('stable-plant-id', 'another-plant-id'));
  assert.throws(() => loadPrototype(renamed.directory), /revision mismatch/);
  const linked = fresh('symlink');
  const original = path.join(linked.directory, 'blobs', hash);
  const external = path.join(root, 'external');
  fs.renameSync(original, external);
  fs.symlinkSync(external, original);
  assert.throws(() => restoreRepresentation(linked.directory, 'a'));
});

test('snapshot pins one deeply immutable manifest and retains only verified pending shared bytes', t => {
  const root = temporary(t);
  const directory = path.join(root, 'snapshot');
  const shared = Buffer.alloc(512, 0x3a), unique = Buffer.alloc(512, 0x9c);
  const opaque = (id, bytes) => ({id, state:id, format:'bin', bytes});
  const original = createPrototype(directory, spec([opaque('one',shared),opaque('unique',unique),opaque('two',shared)]));
  assert.equal(original.blobs[sha256(shared)].codec,'gzip');
  const opened = openPrototypeSnapshot(directory,{cacheLimitBytes:shared.length});
  assert.equal(opened.manifest.revision,original.revision);
  assert.ok(Object.isFrozen(opened.manifest));
  assert.ok(Object.isFrozen(opened.manifest.representations[0].chunks[0]));

  // Publish a different valid canonical manifest in this test-owned directory.
  // The old snapshot retains its original revision and representation index.
  const file = path.join(directory,'manifest.json');
  const replacement = JSON.parse(fs.readFileSync(file,'utf8'));
  replacement.name = 'New manifest revision';
  const {schema,version,assetId,name,representations} = replacement;
  replacement.contentRevision = sha256(canonicalFixture({schema,version,assetId,name,
    representations:representations.map(({chunks,...rep})=>rep),assemblies:[]}));
  delete replacement.revision;
  replacement.revision = sha256(canonicalFixture(replacement));
  fs.writeFileSync(file,canonicalFixture(replacement)+'\n');
  const fresh = openPrototypeSnapshot(directory);
  assert.equal(fresh.manifest.revision,replacement.revision);
  fresh.close();
  assert.equal(opened.manifest.revision,original.revision);
  assert.equal(opened.representation('one').sha256,sha256(shared));
  fs.writeFileSync(file,canonicalFixture({...replacement,name:'Unverified replacement'})+'\n');
  assert.throws(()=>openPrototypeSnapshot(directory),/Prototype revision mismatch/);
  fs.writeFileSync(file,canonicalFixture(replacement)+'\n');

  const first = opened.restore('one');
  assert.deepEqual(first,shared);
  first[0]^=1; // Caller output is a private copy rather than a shared blob.
  assert.deepEqual(opened.restore('one'),shared);
  assert.equal(opened.stats().cachedBytes,shared.length,'Actual retained backing bytes for the short gzip blob');
  assert.deepEqual(opened.restore('unique'),unique);
  assert.equal(opened.stats().peakCachedBytes,shared.length);

  const blobFile = path.join(directory,'blobs',sha256(shared));
  const encoded = fs.readFileSync(blobFile);
  encoded[0]^=1;
  fs.writeFileSync(blobFile,encoded);
  // The pending second representation can use previously verified old bytes.
  assert.deepEqual(opened.restore('two'),shared);
  assert.equal(opened.stats().cachedBytes,0);
  assert.equal(opened.stats().lastUseEvictions,1);
  assert.equal(opened.stats().cacheHits,2);
  assert.equal(opened.stats().blobReads,2);
  assert.throws(()=>restoreRepresentation(directory,'two'),/Encoded blob hash mismatch/);
  // No cached copy is retained after all planned uses. A subsequent request
  // must validate the disk bytes and revoke this open when they are corrupt.
  assert.throws(()=>opened.restore('one'),/Encoded blob hash mismatch/);
  assert.equal(opened.stats().status,'revoked');
  assert.throws(()=>opened.restore('unique'),/closed or revoked/);
});

test('snapshot LRU evicts and releases shared chunks and optional budgets fail before new work', t => {
  const root = temporary(t);
  const directory = path.join(root,'bounded');
  const a = Buffer.alloc(128,1), b = Buffer.alloc(128,2);
  const opaque = (id,bytes)=>({id,state:id,format:'bin',bytes});
  createPrototype(directory,spec([opaque('a1',a),opaque('b1',b),opaque('a2',a),opaque('b2',b)]));
  const opened = openPrototypeSnapshot(directory,{cacheLimitBytes:128,maxRestoredBytes:512,maxDecodedBytes:512});
  for (const [id,bytes] of [['a1',a],['b1',b],['a2',a],['b2',b]]) assert.deepEqual(opened.restore(id),bytes);
  assert.equal(opened.stats().peakCachedBytes,128);
  assert.equal(opened.stats().cachedBytes,0);
  assert.equal(opened.stats().cacheEvictions,1);
  assert.equal(opened.stats().lastUseEvictions,1);
  assert.equal(opened.stats().blobReads,3);
  assert.equal(opened.stats().cacheHits,1);
  assert.equal(opened.stats().decodedBytes,384);
  assert.equal(opened.stats().restoredBytes,512);
  assert.throws(()=>opened.restore('a1'),/restored-byte budget exceeded/);
  assert.equal(opened.stats().blobReads,3);
  const decoded = openPrototypeSnapshot(directory,{maxDecodedBytes:127});
  assert.throws(()=>decoded.restore('a1'),/decoded-byte budget exceeded/);
  assert.equal(decoded.stats().blobReads,0);
  const generic = openPrototypeSnapshot(directory);
  // Generic repeated reads have no new aggregate semantic-editor budget.
  for(let i=0;i<8;i++) assert.deepEqual(generic.restore('a1'),a);
  generic.close();
  assert.equal(generic.stats().cachedBytes,0);
  assert.equal(generic.stats().status,'closed');
  assert.throws(()=>generic.restore('a2'),/closed or revoked/);
});

test('snapshot retains a private exact-sized backing buffer for a short decoded view', t => {
  const root = temporary(t);
  const directory = path.join(root,'aliased-decoder');
  const bytes = Buffer.alloc(512,0x27);
  const manifest = createPrototype(directory,spec(['first','second'].map(id=>({id,state:id,format:'bin',bytes}))));
  assert.equal(manifest.blobs[sha256(bytes)].codec,'gzip');
  const gunzip = zlib.gunzipSync;
  let oversizedView;
  const mocked = t.mock.method(zlib,'gunzipSync',(encoded,options)=>{
    const raw = gunzip(encoded,options);
    const backing = Buffer.alloc(raw.length+8192);
    raw.copy(backing,32);
    oversizedView = backing.subarray(32,32+raw.length);
    return oversizedView;
  });
  const opened = openPrototypeSnapshot(directory,{cacheLimitBytes:bytes.length});
  assert.deepEqual(opened.restore('first'),bytes);
  assert.ok(oversizedView.buffer.byteLength>bytes.length);
  assert.notEqual(oversizedView.byteOffset,0);
  assert.equal(opened.stats().cachedBytes,bytes.length);
  oversizedView[0]^=1;
  assert.deepEqual(opened.restore('second'),bytes);
  assert.equal(mocked.mock.callCount(),1);
  assert.equal(opened.stats().peakCachedBytes,bytes.length);
  assert.equal(opened.stats().cachedBytes,0);
  opened.close();
});

test('snapshot detects uncached disk mutation and a re-signed oversized gzip payload', t => {
  const root = temporary(t);
  const bytes = Buffer.alloc(512,0x99);
  const create = name => {
    const directory = path.join(root,name);
    const manifest = createPrototype(directory,spec([{id:'source',state:'source',format:'bin',bytes}]));
    return {directory,manifest};
  };
  const corrupt = create('corrupt');
  const open = openPrototypeSnapshot(corrupt.directory);
  const key = corrupt.manifest.representations[0].chunks[0].hash;
  const file = path.join(corrupt.directory,'blobs',key);
  const encoded = fs.readFileSync(file);
  encoded[0]^=1;
  fs.writeFileSync(file,encoded);
  assert.throws(()=>open.restore('source'),/Encoded blob hash mismatch/);
  assert.equal(open.stats().status,'revoked');

  const oversized = create('gzip');
  const compressed = gzipSync(Buffer.alloc(bytes.length+1));
  assert.ok(compressed.length<bytes.length);
  fs.writeFileSync(path.join(oversized.directory,'blobs',key),compressed);
  Object.assign(oversized.manifest.blobs[key],{codec:'gzip',encodedBytes:compressed.length,encodedSha256:sha256(compressed)});
  delete oversized.manifest.revision;
  oversized.manifest.revision = sha256(canonicalFixture(oversized.manifest));
  fs.writeFileSync(path.join(oversized.directory,'manifest.json'),canonicalFixture(oversized.manifest)+'\n');
  const decoded = openPrototypeSnapshot(oversized.directory);
  assert.throws(()=>decoded.restore('source'),/larger than|output length|size limit|buffer too large/i);
  assert.equal(decoded.stats().status,'revoked');

  const replaced = create('directory-replaced');
  const pinned = openPrototypeSnapshot(replaced.directory);
  const blobDirectory = path.join(replaced.directory,'blobs');
  const oldDirectory = path.join(root,'original-blobs');
  fs.renameSync(blobDirectory,oldDirectory);
  fs.mkdirSync(blobDirectory);
  fs.copyFileSync(path.join(oldDirectory,key),path.join(blobDirectory,key));
  assert.throws(()=>pinned.restore('source'),/snapshot directory changed/);
  assert.equal(pinned.stats().status,'revoked');
});

test('snapshot restores every representation of the prior signed Electron fixture exactly', () => {
  const directory = path.join(__dirname,'fixtures/morphiv-replay/legacy-electron-limestone.morphiv');
  const opened = openPrototypeSnapshot(directory);
  assert.equal(opened.manifest.revision,'482abc2e635f3e6b6a0f64329e5f5c45e76b5521ce71a3804711b016ffded0b8');
  for(const rep of opened.manifest.representations) {
    const restored = opened.restore(rep.id);
    assert.equal(sha256(restored),rep.sha256);
    assert.deepEqual(restored,restoreRepresentation(directory,rep.id));
  }
  assert.equal(opened.representation('master').sha256,'979548f5c60fe5dc3a31a4962d1ae551763f992693a14731bd16ad86de93d7a9');
  assert.equal(opened.stats().cachedBytes,0);
  opened.close();
});


test('opaque formats preserve file bytes and explicit dependency and animation evidence', t => {
  const root = temporary(t);
  const input = spec([
    { id: 'scene', state: { clip: 'annual-growth', season: 'spring' }, hold: 'draft', format: 'gltf',
      role: 'source', bytes: Buffer.from('{"buffers":[{"uri":"assets/mesh.bin"}]}'),
      dependencies: [{ uri: 'assets/mesh.bin', representationId: 'geometry' }],
      evidence: { animationProvenance: { status: 'unknown', claimedTrack: 'morph-target' } } },
    { id: 'geometry', state: 'source', format: 'bin', bytes: Buffer.from([0x05, 0x12, 0xff]) },
    ...['usd', 'usda', 'usdc', 'dae', 'fbx', 'obj', 'mtl', 'ply', 'stl', 'abc', 'reality', '3mf', 'step', 'iges',
      'ifc', 'jpg', 'jpeg', 'webp', 'ktx2', 'exr'].map(format => ({ id: format, format, state: 'archive', bytes: Buffer.from(format) }))
  ]);
  const folder = path.join(root, 'opaque');
  const manifest = createPrototype(folder, input);
  assert.equal(manifest.representations[0].validation, 'opaque-byte-integrity');
  assert.deepEqual(manifest.representations[0].state, input.representations[0].state);
  assert.deepEqual(manifest.representations[0].dependencies, input.representations[0].dependencies);
  assert.deepEqual(manifest.representations[0].evidence.animationProvenance, input.representations[0].evidence.animationProvenance);
  for (const rep of input.representations) assert.deepEqual(restoreRepresentation(folder, rep.id), rep.bytes);
  const scene = input.representations[0];
  assert.throws(() => createPrototype(path.join(root, 'missing'), spec([scene])), /Missing prototype dependency/);
  assert.throws(() => createPrototype(path.join(root, 'traversal'), spec([
    { ...scene, dependencies: [{ uri: '%2e%2e/mesh.bin', representationId: 'geometry' }] }, input.representations[1]
  ])), /Invalid prototype dependency/);
});


test('valid overlapping views and a meshopt fallback buffer retain opaque BIN bytes', t => {
  const root = temporary(t);
  const bin = Buffer.alloc(12, 7);
  const overlap = glb({ asset: { version: '2.0' }, buffers: [{ byteLength: 12 }],
    bufferViews: [{ buffer: 0, byteLength: 8 }, { buffer: 0, byteOffset: 4, byteLength: 8 }] }, bin);
  const fallback = glb({ asset: { version: '2.0' }, extensionsRequired: ['EXT_meshopt_compression'],
    buffers: [{ byteLength: 12 }, { byteLength: 48, extensions: { EXT_meshopt_compression: { fallback: true } } }],
    bufferViews: [{ buffer: 1, byteLength: 48, extensions: { EXT_meshopt_compression: {
      buffer: 0, byteOffset: 0, byteLength: 12, byteStride: 12, count: 4, mode: 'ATTRIBUTES' } } }] }, bin);
  const folder = path.join(root, 'opaque-bin');
  const manifest = createPrototype(folder, spec([model('overlap', overlap), model('fallback', fallback)]));
  for (const rep of manifest.representations) assert.equal(rep.chunks.at(-1).kind, 'opaque-chunk');
  assert.deepEqual(restoreRepresentation(folder, 'overlap'), overlap);
  assert.deepEqual(restoreRepresentation(folder, 'fallback'), fallback);
});

function deterministicBytes(length) {
  const bytes = Buffer.alloc(length);
  let state = 0xc0ffee;
  for (let i = 0; i < length; i++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    bytes[i] = state & 255;
  }
  return bytes;
}

function largeViewGLB(bytes, image = false) {
  const document = { asset: { version: '2.0' }, buffers: [{ byteLength: bytes.length }],
    bufferViews: [{ buffer: 0, byteLength: bytes.length }] };
  if (image) document.images = [{ bufferView: 0, mimeType: 'image/png' }];
  return glb(document, bytes);
}

function canonicalFixture(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalFixture).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonicalFixture(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

test('optional CDC reuses unchanged bytes after insertion, and restores exact layouts deterministically', t => {
  const root = temporary(t);
  const original = deterministicBytes(1024 * 1024);
  const shifted = Buffer.concat([original.subarray(0, 200000), Buffer.alloc(4096, 0x56), original.subarray(200000)]);
  const first = largeViewGLB(original);
  const second = largeViewGLB(shifted);
  const image = largeViewGLB(original, true); // Byte-layout fixture for a view marked as an embedded image.
  const input = spec([model('first', first), model('second', second), model('image', image)]);
  const baseline = createPrototype(path.join(root, 'default'), input, { compress: false });
  assert.equal(baseline.chunking, undefined);
  const folder = path.join(root, 'cdc');
  const manifest = createPrototype(folder, input, { compress: false, chunking: 'cdc-v1' });
  const again = createPrototype(path.join(root, 'again'), input, { compress: false, chunking: 'cdc-v1' });
  assert.equal(manifest.revision, again.revision);
  assert.equal(manifest.chunking, 'cdc-v1');
  const firstChunks = manifest.representations[0].chunks.filter(chunk => chunk.kind === 'bufferView');
  const secondHashes = new Set(manifest.representations[1].chunks.filter(chunk => chunk.kind === 'bufferView').map(chunk => chunk.hash));
  const sharedBytes = firstChunks.filter(chunk => secondHashes.has(chunk.hash)).reduce((sum, chunk) => sum + manifest.blobs[chunk.hash].rawBytes, 0);
  assert.ok(sharedBytes > original.length / 2, `Only ${sharedBytes} unchanged bytes reused`);
  assert.ok(firstChunks.length > 1);
  assert.ok(firstChunks.every(chunk => manifest.blobs[chunk.hash].rawBytes <= 128 * 1024));
  assert.equal(manifest.representations[2].chunks.filter(chunk => chunk.kind === 'bufferView').length, 1);
  assert.equal(manifest.representations[2].chunks.find(chunk => chunk.kind === 'bufferView').hash, sha256(original));
  assert.deepEqual(restoreRepresentation(folder, 'first'), first);
  assert.deepEqual(restoreRepresentation(folder, 'second'), second);
  assert.deepEqual(restoreRepresentation(folder, 'image'), image);
  assert.throws(() => createPrototype(path.join(root, 'unknown'), input, { chunking: 'other' }), /profile/);
  const manifestFile = path.join(folder, 'manifest.json');
  const rewritten = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  rewritten.chunking = 'other';
  fs.writeFileSync(manifestFile, canonicalFixture(rewritten) + '\n');
  assert.throws(() => loadPrototype(folder), /profile/);
  rewritten.chunking = 'view-v1';
  delete rewritten.revision;
  rewritten.revision = sha256(canonicalFixture(rewritten));
  fs.writeFileSync(manifestFile, canonicalFixture(rewritten) + '\n');
  assert.throws(() => restoreRepresentation(folder, 'first'), /chunk layout mismatch/);
});


function fixtureCRC32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return (~value) >>> 0;
}

function storedZIP(entries) {
  const localRecords = [];
  const centralRecords = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const payload = entry.bytes;
    const checksum = fixtureCRC32(payload);
    const flags = 0x0800 | (entry.descriptor ? 8 : 0);
    let extraLength = (64 - (localOffset + 30 + name.length) % 64) % 64;
    if (extraLength > 0 && extraLength < 4) extraLength += 64;
    const extra = Buffer.alloc(extraLength);
    if (extra.length) { extra.writeUInt16LE(0x1986); extra.writeUInt16LE(extra.length - 4, 2); }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6);
    if (!entry.descriptor) {
      local.writeUInt32LE(checksum, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(payload.length, 22);
    }
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(extra.length, 28);
    const descriptor = Buffer.alloc(entry.descriptor ? (entry.descriptor === 'signed' ? 16 : 12) : 0);
    if (descriptor.length) {
      const offset = descriptor.length === 16 ? 4 : 0;
      if (offset) descriptor.writeUInt32LE(0x08074b50);
      descriptor.writeUInt32LE(checksum, offset); descriptor.writeUInt32LE(payload.length, offset + 4);
      descriptor.writeUInt32LE(payload.length, offset + 8);
    }
    const record = Buffer.concat([local, name, extra, payload, descriptor]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8); central.writeUInt32LE(checksum, 16); central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(payload.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0x81a40000, 38); central.writeUInt32LE(localOffset, 42);
    localRecords.push(record); centralRecords.push(Buffer.concat([central, name])); localOffset += record.length;
  }
  const allCentral = Buffer.concat(centralRecords);
  const comment = Buffer.from('test archive');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(allCentral.length, 12); end.writeUInt32LE(localOffset, 16); end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...localRecords, allCentral, end, comment]);
}

test('hybrid archive profile shares original USDZ entry bytes including embedded GLB image payloads', t => {
  const root = temporary(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZuoAAAAASUVORK5CYII=', 'base64');
  const imageBin = Buffer.alloc(Math.ceil(png.length / 4) * 4);
  png.copy(imageBin);
  const modelWithImage = glb({asset: {version: '2.0'}, buffers: [{byteLength: png.length}],
    bufferViews: [{buffer: 0, byteLength: png.length}], images: [{bufferView: 0, mimeType: 'image/png'}]}, imageBin);
  const first = storedZIP([{name: 'scene.usda', bytes: Buffer.from('#usda 1.0\ndef Xform "A" {}')},
    {name: 'textures/pixel.png', bytes: png, descriptor: 'signed'}]);
  const second = storedZIP([{name: 'scene.usda', bytes: Buffer.from('#usda 1.0\ndef Xform "B" {}')},
    {name: 'images/pixel.png', bytes: png, descriptor: 'unsigned'}]);
  const input = spec([model('model', modelWithImage), ...[first, second].map((bytes, i) =>
    ({id: `archive-${i}`, state: 'source', format: 'usdz', bytes}))]);
  const defaultFolder = path.join(root, 'default');
  const defaultManifest = createPrototype(defaultFolder, input, {compress: false});
  assert.equal(defaultManifest.representations[1].chunks[0].kind, 'opaque');
  const folder = path.join(root, 'hybrid');
  const manifest = createPrototype(folder, input, {compress: false, chunking: 'hybrid-v1'});
  const expectedHash = sha256(png);
  for (const rep of manifest.representations.slice(1)) {
    assert.equal(rep.validation, 'opaque-byte-integrity');
    assert.ok(rep.chunks.some(chunk => chunk.kind === 'archive-payload' && chunk.hash === expectedHash));
    assert.ok(rep.chunks.some(chunk => chunk.kind === 'archive-metadata'));
  }
  assert.ok(manifest.representations[0].chunks.some(chunk => chunk.kind === 'bufferView' && chunk.hash === expectedHash));
  for (const rep of input.representations) assert.deepEqual(restoreRepresentation(folder, rep.id), rep.bytes);
  assert.ok(prototypeStats(folder).uniqueRawBytes < prototypeStats(defaultFolder).uniqueRawBytes);
});

test('hybrid profile archives unsafe, truncated or corrupt ZIP structures opaquely', t => {
  const root = temporary(t);
  const first = storedZIP([{name: 'scene.usda', bytes: Buffer.from('scene')}]);
  const corrupted = Buffer.from(first); corrupted[64] ^= 1; // Fixture has a stored payload aligned at byte 64.
  const unsafe = storedZIP([{name: '../scene.usda', bytes: Buffer.from('scene')}]);
  const truncated = first.subarray(0, -1);
  const input = spec([corrupted, unsafe, truncated].map((bytes,i) => ({id: `bad-${i}`, state: 'archive', format: 'usdz', bytes})));
  const folder = path.join(root, 'opaque');
  const manifest = createPrototype(folder, input, {chunking: 'hybrid-v1'});
  for (const rep of manifest.representations) {
    assert.equal(rep.chunks.length, 1);
    assert.equal(rep.chunks[0].kind, 'opaque');
  }
  for (const rep of input.representations) assert.deepEqual(restoreRepresentation(folder, rep.id), rep.bytes);
});


test('assembly IDs and meter transforms are stable, held, reusable, and independent of package encoding', t => {
  const root = temporary(t);
  const first = model('plant-a', fixture(), {hold: {status: 'held', reason: 'Appearance unverified'}});
  const second = model('plant-b', fixture('winter'), {hold: 'Research only'});
  const hardscape = model('bench', fixture('bench'), {role: 'hardscape'});
  const assembly = { id: 'garden-group', name: 'Illustrative group', units: 'm', instances: [
    {id: 'a1', representationId: 'plant-a', translationM: [0, 0, 0], role: 'plant'},
    {id: 'a2', representationId: 'plant-a', translationM: [1.25, 0, 2], rotationQuaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: [1.2, 1.2, 1.2]},
    {id: 'b1', representationId: 'plant-b', translationM: [3, 0, 4], evidence: {source: 'illustrative placement'}},
    {id: 'bench1', representationId: 'bench', translationM: [3, 0, 0], role: 'hardscape'}
  ], constraints: [{type: 'spacing', status: 'unverified', evidence: {source: 'illustrative geometry only'}}] };
  const originalAssembly = structuredClone(assembly);
  const input = {...spec([first, second, hardscape]), assemblies: [assembly]};
  const folder = path.join(root, 'gzip');
  const manifest = createPrototype(folder, input);
  const alternate = createPrototype(path.join(root, 'identity'), input, {compress: false, chunking: 'hybrid-v1'});
  assert.deepEqual(assembly, originalAssembly);
  assert.equal(manifest.contentRevision, alternate.contentRevision);
  assert.notEqual(manifest.revision, alternate.revision);
  const selected = selectAssembly(folder, 'garden-group');
  assert.equal(selected.status, 'research-preview');
  assert.equal(selected.instances.length, 4);
  assert.deepEqual(selected.instances[0].rotationQuaternion, [0, 0, 0, 1]);
  assert.deepEqual(selected.instances[0].scale, [1, 1, 1]);
  assert.deepEqual(selected.instances[0].representation.hold, first.hold);
  assert.equal(selected.instances[1].representation.sha256, selected.instances[0].representation.sha256);
  assert.equal(selected.instances[3].representation.role, 'hardscape');
  assert.equal(selected.constraints[0].status, 'unverified');
  selected.instances[0].representation.hold.status = 'approved';
  selected.instances[0].translationM[0] = 500;
  assert.equal(selectAssembly(folder, 'garden-group').instances[0].representation.hold.status, 'held');
  assert.deepEqual(selectAssembly(folder, 'garden-group').instances[0].translationM, [0, 0, 0]);
  const changed = {...assembly, instances: [{...assembly.instances[0], translationM: [0.5, 0, 0]}, ...assembly.instances.slice(1)]};
  const revised = createPrototype(path.join(root, 'moved'), {...input, assemblies: [changed]});
  assert.notEqual(revised.contentRevision, manifest.contentRevision);
  assert.throws(() => selectAssembly(folder, 'missing'), /Unknown assembly/);
});

test('assembly validation rejects invalid references, duplicate identities, transforms, units, and claims', t => {
  const root = temporary(t);
  const input = spec([model('plant', fixture())]);
  const instance = {id: 'one', representationId: 'plant', translationM: [0, 0, 0]};
  const assembly = {id: 'group', units: 'm', instances: [instance]};
  const cases = [
    [{...assembly, units: 'feet'}],
    [assembly, assembly],
    [{...assembly, instances: [instance, instance]}],
    [{...assembly, instances: [{...instance, representationId: 'missing'}]}],
    [{...assembly, instances: [{...instance, translationM: [0, NaN, 0]}]}],
    [{...assembly, instances: [{...instance, translationM: [0, 0]}]}],
    [{...assembly, instances: [{...instance, rotationQuaternion: [0, 0, 0, 2]}]}],
    [{...assembly, instances: [{...instance, scale: [1, 0, 1]}]}],
    [{...assembly, constraints: [{type: 'companion', status: 'verified', evidence: 'unknown'}]}],
    [{...assembly, constraints: [{type: 'spacing', status: 'unverified'}]}]
  ];
  cases.forEach((assemblies, index) => assert.throws(() => createPrototype(path.join(root, `bad-${index}`),
    {...input, assemblies}), /assembly/i));
  assert.deepEqual(fs.readdirSync(root), []);
});

test('content revision is verified separately from package revision and old manifests remain readable', t => {
  const root = temporary(t);
  const folder = path.join(root, 'package');
  const original = fixture();
  createPrototype(folder, spec([model('a', original)]));
  const file = path.join(folder, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const resign = () => {
    delete manifest.revision;
    manifest.revision = sha256(canonicalFixture(manifest));
    fs.writeFileSync(file, canonicalFixture(manifest) + '\n');
  };
  manifest.contentRevision = '0'.repeat(64);
  resign();
  assert.throws(() => loadPrototype(folder), /content revision mismatch/);
  delete manifest.contentRevision;
  resign();
  assert.equal(loadPrototype(folder).contentRevision, undefined);
  assert.deepEqual(restoreRepresentation(folder, 'a'), original);
});


function editableAssemblyPackage(directory) {
  const first = model('plant', fixture(), {hold: {status: 'held', reason: 'Botanical identity unverified'}});
  const second = model('bench', fixture('bench'), {role: 'hardscape', hold: 'Research only'});
  const manifest = createPrototype(directory, {...spec([first, second]), assemblies: [
    {id: 'garden', units: 'm', instances: [
      {id: 'plant-one', representationId: 'plant', translationM: [0, 0, 0]},
      {id: 'plant-two', representationId: 'plant', translationM: [2, 0, 0]},
      {id: 'bench-one', representationId: 'bench', translationM: [3, 0, 0]}
    ], constraints: [{status: 'unverified', evidence: 'Illustrative spacing only'}]},
    {id: 'other', units: 'm', instances: [{id: 'plant-one', representationId: 'plant', translationM: [1, 0, 1]}]}
  ]}, {chunking: 'hybrid-v1'});
  return {manifest, representations: [first, second]};
}

test('revising placement creates an independent immutable package with unchanged blobs and holds', t => {
  const root = temporary(t);
  const source = path.join(root, 'source');
  const target = path.join(root, 'revision');
  const {manifest: initial, representations} = editableAssemblyPackage(source);
  const previousManifest = fs.readFileSync(path.join(source, 'manifest.json'));
  const request = {edits: [
    {instanceId: 'plant-one', translationM: [4, 0, 8], rotationQuaternion: [0, 1, 0, 0], scale: [1, 1.2, 1]},
    {instanceId: 'plant-two', remove: true}
  ]};
  const requestCopy = structuredClone(request);
  const {manifest, receipt} = reviseAssembly(source, 'garden', request, target);
  assert.deepEqual(request, requestCopy);
  assert.equal(manifest.assetId, initial.assetId);
  assert.notEqual(manifest.revision, initial.revision);
  assert.notEqual(manifest.contentRevision, initial.contentRevision);
  assert.equal(receipt.sourceRevision, initial.revision);
  assert.equal(receipt.contentRevision, manifest.contentRevision);
  assert.deepEqual(receipt.editedInstanceIds, ['plant-one']);
  assert.deepEqual(receipt.removedInstanceIds, ['plant-two']);
  assert.equal(receipt.reusedBlobs, Object.keys(initial.blobs).length);
  assert.equal(receipt.reusedEncodedBytes, prototypeStats(source).encodedBytes);
  assert.equal(receipt.reusedRawBytes, prototypeStats(source).uniqueRawBytes);
  assert.deepEqual(manifest.blobs, JSON.parse(previousManifest).blobs);
  assert.deepEqual(manifest.representations, initial.representations);
  assert.deepEqual(manifest.assemblies[1], initial.assemblies[1]);
  assert.deepEqual(manifest.assemblies[0].constraints, initial.assemblies[0].constraints);
  assert.deepEqual(manifest.assemblies[0].instances.map(instance => instance.id), ['plant-one', 'bench-one']);
  const selected = selectAssembly(target, 'garden');
  assert.deepEqual(selected.instances[0].translationM, [4, 0, 8]);
  assert.deepEqual(selected.instances[0].scale, [1, 1.2, 1]);
  assert.deepEqual(selected.instances[0].rotationQuaternion, [0, 1, 0, 0]);
  assert.deepEqual(selected.instances[0].representation.hold, initial.representations[0].hold);
  assert.deepEqual(fs.readFileSync(path.join(source, 'manifest.json')), previousManifest);
  for (const rep of representations) {
    assert.deepEqual(restoreRepresentation(source, rep.id), rep.bytes);
    assert.deepEqual(restoreRepresentation(target, rep.id), rep.bytes);
  }
  for (const hash of Object.keys(initial.blobs)) {
    const sourceFile = path.join(source, 'blobs', hash);
    const targetFile = path.join(target, 'blobs', hash);
    assert.deepEqual(fs.readFileSync(sourceFile), fs.readFileSync(targetFile));
  }
  assert.deepEqual(loadPrototype(target), manifest);
  assert.equal(receipt.manifestSha256, sha256(fs.readFileSync(path.join(target, 'manifest.json'))));
  assert.equal(receipt.newBlobBytes, 0);
  const hash = Object.keys(initial.blobs)[0];
  const changedFile = path.join(target, 'blobs', hash);
  const changedBytes = fs.readFileSync(changedFile);
  const originalBytes = Buffer.from(changedBytes);
  changedBytes[0] ^= 1;
  fs.writeFileSync(changedFile, changedBytes);
  assert.deepEqual(fs.readFileSync(path.join(source, 'blobs', hash)), originalBytes);
});

test('assembly revision rejects invalid edits and source-contained destination before writes', t => {
  const root = temporary(t);
  const source = path.join(root, 'source');
  editableAssemblyPackage(source);
  const initial = fs.readFileSync(path.join(source, 'manifest.json'));
  const cases = [
    [{instanceId: 'missing', translationM: [1, 0, 0]}],
    [{instanceId: 'plant-one', translationM: [1, 0, 0]}, {instanceId: 'plant-one', remove: true}],
    [{instanceId: 'plant-one', remove: true, translationM: [1, 0, 0]}],
    [{instanceId: 'plant-one', remove: false}],
    [{instanceId: 'plant-one', scale: [0, 1, 1]}],
    [{instanceId: 'plant-one', rotationQuaternion: [0, 0, 0, 2]}],
    [{instanceId: 'plant-one', translationM: [Infinity, 0, 0]}],
    [{instanceId: 'plant-one', representationId: 'bench'}],
    [{instanceId: 'plant-one', hold: 'approved'}],
    [{instanceId: 'plant-one', remove: true}, {instanceId: 'plant-two', remove: true}, {instanceId: 'bench-one', remove: true}]
  ];
  cases.forEach((edits, index) => assert.throws(() => reviseAssembly(source, 'garden', {edits}, path.join(root, `bad-${index}`)), /assembly/i));
  const request = {edits: [{instanceId: 'plant-one', translationM: [2, 0, 0]}]};
  assert.throws(() => reviseAssembly(source, 'garden', request, source), /outside the source/);
  assert.throws(() => reviseAssembly(source, 'garden', request, path.join(source, 'nested')), /outside the source/);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(source, alias, 'dir');
  assert.throws(() => reviseAssembly(source, 'garden', request, path.join(alias, 'nested')), /outside the source/);
  assert.deepEqual(fs.readdirSync(root).sort(), ['alias', 'source']);
  const occupied = path.join(root, 'occupied');
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, 'marker'), 'untouched');
  assert.throws(() => reviseAssembly(source, 'garden', request, occupied), /destination must be empty/);
  assert.equal(fs.readFileSync(path.join(occupied, 'marker'), 'utf8'), 'untouched');
  assert.deepEqual(fs.readFileSync(path.join(source, 'manifest.json')), initial);
});

test('a corrupted source blob cannot publish an assembly revision manifest', t => {
  const root = temporary(t);
  const source = path.join(root, 'source');
  const target = path.join(root, 'revision');
  const {manifest} = editableAssemblyPackage(source);
  const hash = Object.keys(manifest.blobs)[0];
  const file = path.join(source, 'blobs', hash);
  const bytes = fs.readFileSync(file);
  bytes[0] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.throws(() => reviseAssembly(source, 'garden', {edits: [{instanceId: 'plant-one', translationM: [1, 0, 0]}]}, target), /hash mismatch/);
  assert.equal(fs.existsSync(path.join(target, 'manifest.json')), false);
});

async function physicalMeshoptFixture() {
  const { MeshoptEncoder, MeshoptDecoder } = await import('meshoptimizer');
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  const count = 1024;
  const stride = 12;
  const geometry = Buffer.alloc(count * stride);
  for (let i = 0; i < count; i++) {
    geometry.writeFloatLE(i % 32, i * stride);
    geometry.writeFloatLE(Math.floor(i / 32), i * stride + 4);
  }
  const encoded = Buffer.from(MeshoptEncoder.encodeGltfBuffer(geometry, count, stride, 'ATTRIBUTES', 0));
  const decoded = Buffer.alloc(geometry.length);
  MeshoptDecoder.decodeGltfBuffer(decoded, count, stride, encoded, 'ATTRIBUTES', 'NONE');
  assert.deepEqual(decoded, geometry);
  const image = await require('sharp')(deterministicBytes(128 * 128 * 4), {
    raw: { width: 128, height: 128, channels: 4 }
  }).png().toBuffer();
  const makePhysical = payload => {
    const imageOffset = Math.ceil((4 + payload.length + 5) / 4) * 4;
    const length = imageOffset + image.length;
    const bin = Buffer.alloc(Math.ceil(length / 4) * 4);
    bin.fill(0x73, 0, length);
    payload.copy(bin, 4);
    image.copy(bin, imageOffset);
    return { bin, length, imageOffset };
  };
  const standard = makePhysical(geometry);
  const compact = makePhysical(encoded);
  const makeDocument = (physical, compressed) => ({
    asset: { version: '2.0' },
    ...(compressed ? { extensionsUsed: ['EXT_meshopt_compression'], extensionsRequired: ['EXT_meshopt_compression'] } : {}),
    buffers: [{ byteLength: physical.length }, ...(compressed ? [{
      byteLength: geometry.length,
      extensions: { EXT_meshopt_compression: { fallback: true } }
    }] : [])],
    bufferViews: [{
      buffer: compressed ? 1 : 0, byteOffset: compressed ? 0 : 4, byteLength: geometry.length,
      ...(compressed ? { extensions: { EXT_meshopt_compression: {
        buffer: 0, byteOffset: 4, byteLength: encoded.length, byteStride: stride, mode: 'ATTRIBUTES', count
      } } } : {})
    }, { buffer: 0, byteOffset: physical.imageOffset, byteLength: image.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count, type: 'VEC3' }],
    images: [{ bufferView: 1, mimeType: 'image/png' }]
  });
  return {
    standard: glb(makeDocument(standard, false), standard.bin, true),
    compact: glb(makeDocument(compact, true), compact.bin, true),
    document: makeDocument(compact, true), bin: compact.bin, image, encoded
  };
}

test('physical meshopt profile shares exact stored images with standard GLB and preserves legacy archives', async t => {
  const root = temporary(t);
  const { standard, compact, image, encoded } = await physicalMeshoptFixture();
  const input = spec([model('compact', compact), model('standard', standard)]);
  assert.equal(choosePackingProfile(input.representations), 'physical-hybrid-v2');
  assert.doesNotThrow(() => validateArchiveGlb(standard));
  assert.doesNotThrow(() => validateArchiveGlb(new Uint8Array(compact)));
  assert.equal(choosePackingProfile([model('standard', standard), model('plain', fixture())]), 'hybrid-v1');
  assert.equal(choosePackingProfile([{ format: 'png', bytes: image }]), 'hybrid-v1');
  const imageHash = sha256(image);
  let hybrid;
  for (const profile of ['view-v1', 'cdc-v1', 'hybrid-v1']) {
    const folder = path.join(root, profile);
    const manifest = createPrototype(folder, input, { chunking: profile });
    assert.ok(manifest.representations[0].chunks.some(chunk => chunk.kind === 'opaque-chunk'));
    assert.ok(!manifest.representations[0].chunks.some(chunk => chunk.hash === imageHash));
    for (const rep of input.representations) assert.deepEqual(restoreRepresentation(folder, rep.id), rep.bytes);
    if (profile === 'hybrid-v1') hybrid = manifest;
  }
  const target = path.join(root, 'physical');
  const manifest = createPrototype(target, input, { chunking: 'physical-hybrid-v1' });
  assert.equal(manifest.chunking, 'physical-hybrid-v1');
  assert.equal(manifest.contentRevision, hybrid.contentRevision);
  assert.notEqual(manifest.revision, hybrid.revision);
  for (const rep of manifest.representations) {
    assert.equal(rep.chunks.filter(chunk => chunk.kind === 'bufferView' && chunk.hash === imageHash).length, 1);
  }
  assert.ok(manifest.representations[0].chunks.some(chunk => chunk.kind === 'bufferView' && chunk.hash === sha256(encoded)));
  assert.deepEqual(manifest.representations[1].chunks, hybrid.representations[1].chunks);
  assert.ok(prototypeStats(target).totalBytes < prototypeStats(path.join(root, 'hybrid-v1')).totalBytes - image.length / 2);
  for (const rep of input.representations) assert.deepEqual(restoreRepresentation(target, rep.id), rep.bytes);
});

test('physical meshopt profile falls back for ambiguous valid ranges and rejects malformed bounds', async t => {
  const root = temporary(t);
  const { document, bin, image } = await physicalMeshoptFixture();
  const rep = mutate => {
    const copy = structuredClone(document);
    mutate(copy);
    return model('meshopt', glb(copy, bin));
  };
  const safeOpaqueCases = [
    doc => doc.bufferViews.push({ buffer: 0, byteOffset: 8, byteLength: 8 }),
    doc => {
      const first = doc.bufferViews[0];
      doc.buffers[1].byteLength += 12;
      doc.bufferViews.push({ ...first, byteOffset: 12 });
    },
    doc => { doc.bufferViews[1].extensions = { VENDOR_custom_view: {} }; }
  ];
  for (const [index, mutate] of safeOpaqueCases.entries()) {
    const input = rep(mutate);
    assert.equal(choosePackingProfile([input]), 'hybrid-v1');
    const folder = path.join(root, 'opaque-' + index);
    const manifest = createPrototype(folder, spec([input]), { chunking: 'physical-hybrid-v1' });
    assert.equal(manifest.representations[0].chunks.at(-1).kind, 'opaque-chunk');
    assert.deepEqual(restoreRepresentation(folder, input.id), input.bytes);
  }
  const alias = rep(doc => {
    doc.images.push({ bufferView: 2, mimeType: 'image/png' });
    doc.bufferViews.push({ ...doc.bufferViews[1] });
  });
  assert.equal(choosePackingProfile([alias]), 'physical-hybrid-v2');
  const aliasFolder = path.join(root, 'exact-alias');
  const manifest = createPrototype(aliasFolder, spec([alias]), { chunking: 'physical-hybrid-v1' });
  assert.equal(manifest.representations[0].chunks.filter(chunk => chunk.hash === sha256(image)).length, 1);
  assert.deepEqual(restoreRepresentation(aliasFolder, alias.id), alias.bytes);
  const malformed = [
    [doc => { doc.bufferViews[0].extensions.EXT_meshopt_compression.byteOffset = doc.buffers[0].byteLength; }, /source range/],
    [doc => { doc.bufferViews[0].byteOffset = 4; }, /bufferView range/],
    [doc => { doc.bufferViews[0].extensions.EXT_meshopt_compression.buffer = 1; }, /source range/],
    [doc => { doc.bufferViews[0].extensions.EXT_meshopt_compression.byteOffset = null; }, /source range/],
    [doc => { doc.bufferViews[0].extensions.EXT_meshopt_compression.count--; }, /decode shape/],
    [doc => { doc.bufferViews[0].extensions.EXT_meshopt_compression.mode = 'OTHER'; }, /mode or filter/],
    [doc => {
      const view = doc.bufferViews[0];
      view.byteStride = 256;
      Object.assign(view.extensions.EXT_meshopt_compression, {byteStride:256,count:view.byteLength / 256});
    }, /decode shape/],
    [doc => {
      const view = doc.bufferViews[0];
      view.byteStride = 2;
      Object.assign(view.extensions.EXT_meshopt_compression, {byteStride:2,count:view.byteLength / 2,mode:'INDICES'});
    }, /decode shape/],
    [doc => { delete doc.bufferViews[0].extensions; }, /source range/],
    [doc => { doc.buffers[0].extensions = { EXT_meshopt_compression: { fallback: true } }; }, /Physical GLB buffer/]
  ];
  for (const [index, [mutate, error]] of malformed.entries()) {
    const input = rep(mutate);
    assert.throws(() => validateArchiveGlb(input.bytes), error);
    assert.throws(() => createPrototype(path.join(root, 'invalid-' + index), spec([input]), { chunking: 'physical-hybrid-v1' }), error);
    const folder = path.join(root, 'v2-' + index);
    if ([0,1,2,8].includes(index)) {
      assert.throws(() => choosePackingProfile([input]), error);
      assert.throws(() => createPrototype(folder, spec([input]), { chunking: 'physical-hybrid-v2' }), error);
    } else {
      assert.equal(choosePackingProfile([input]), 'hybrid-v1');
      const preserved = createPrototype(folder, spec([input]), { chunking: 'physical-hybrid-v2' });
      assert.equal(preserved.representations[0].chunks.at(-1).kind, 'opaque-chunk');
      assert.deepEqual(restoreRepresentation(folder,input.id),input.bytes);
    }
  }
});


test('physical v2 shares valid material-extension image bytes while v1 retains its original opaque layout', async t => {
  const root = temporary(t);
  const {document, bin, standard, image} = await physicalMeshoptFixture();
  document.extensionsUsed.push('KHR_texture_transform');
  document.textures = [{source:0}];
  document.materials = [{pbrMetallicRoughness:{baseColorTexture:{
    index:0,extensions:{KHR_texture_transform:{offset:[0.1,0.2]}}
  }}}];
  const compact = glb(document,bin);
  const input = spec([model('compact',compact),model('standard',standard)]);
  const before = createPrototype(path.join(root,'v1'),input,{chunking:'physical-hybrid-v1'});
  const after = createPrototype(path.join(root,'v2'),input,{chunking:choosePackingProfile(input.representations)});
  const imageHash = sha256(image);
  assert.ok(before.representations[0].chunks.some(chunk => chunk.kind === 'opaque-chunk'));
  assert.equal(after.chunking,'physical-hybrid-v2');
  assert.ok(after.representations.every(rep => rep.chunks.some(chunk => chunk.kind === 'bufferView' && chunk.hash === imageHash)));
  assert.equal(before.contentRevision,after.contentRevision);
  for (const profile of ['v1','v2']) {
    const directory = path.join(root,profile);
    const snapshot = openPrototypeSnapshot(directory);
    for (const rep of input.representations) {
      assert.deepEqual(restoreRepresentation(directory,rep.id),rep.bytes);
      assert.deepEqual(snapshot.restore(rep.id),rep.bytes);
    }
    assert.equal(snapshot.stats().cachedBytes,0);
    snapshot.close();
  }
  assert.ok(prototypeStats(path.join(root,'v2')).totalBytes < prototypeStats(path.join(root,'v1')).totalBytes - image.length / 2);

  // Every declared blob and representation digest remains valid in this
  // re-signed manifest; a false physical chunk kind must still fail replay.
  const alteredDirectory = path.join(root,'altered-v2');
  const altered = createPrototype(alteredDirectory,input,{chunking:'physical-hybrid-v2'});
  altered.representations[0].chunks[0].kind='opaque';
  delete altered.revision;
  altered.revision = sha256(canonicalFixture(altered));
  fs.writeFileSync(path.join(alteredDirectory,'manifest.json'),canonicalFixture(altered)+'\n');
  const invalid = openPrototypeSnapshot(alteredDirectory);
  assert.throws(()=>invalid.restore('compact'),/chunk layout mismatch/);
  assert.throws(()=>restoreRepresentation(alteredDirectory,'compact'),/chunk layout mismatch/);
  assert.equal(invalid.stats().status,'revoked');
});

test('browser and native generic readers reject identical malformed canonical manifests', async t => {
  const root = temporary(t);
  const {openAssetPrototype} = await import('../renderer/asset-prototype.mjs');
  const folder = path.join(root,'archive');
  const input = {...spec([model('a',fixture()),model('b',fixture())]), assemblies:[{
    id:'assembly',units:'m',instances:[{id:'instance',representationId:'a',translationM:[0,0,0]}],
    constraints:[{status:'unverified',evidence:'mock evidence'}]
  }]};
  const good = createPrototype(folder,input);
  const manifestFile = path.join(folder,'manifest.json');
  const original = fs.readFileSync(manifestFile);
  const readBlob = hash => fs.promises.readFile(path.join(folder,'blobs',hash));
  assert.equal((await openAssetPrototype(original,readBlob)).manifest.revision,good.revision);
  const cases = [
    manifest => { manifest.assetId = 'a'.repeat(4097); },
    manifest => { manifest.name = 'n'.repeat(4097); },
    manifest => { manifest.representations[0].dependencies = [{uri:'x'.repeat(4097),representationId:'b'}]; },
    manifest => { manifest.representations[0].sha256 = [manifest.representations[0].sha256]; },
    manifest => { manifest.representations[0].chunks[0].hash = [manifest.representations[0].chunks[0].hash]; },
    manifest => { manifest.representations[0].hold = '  '; },
    manifest => { manifest.representations[0].hold = {status:'held',reason:'  '}; },
    manifest => { manifest.assemblies[0].unknown = true; },
    manifest => { manifest.assemblies[0].instances[0].unknown = true; },
    manifest => { manifest.assemblies[0].constraints[0].evidence = {}; },
    manifest => { manifest.assemblies[0].constraints[0].evidence = '  '; }
  ];
  const rejected = async bytes => {
    fs.writeFileSync(manifestFile,bytes);
    assert.throws(() => loadPrototype(folder));
    await assert.rejects(openAssetPrototype(bytes,readBlob));
  };
  await rejected(Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),original]));
  for (const mutate of cases) {
    const manifest = structuredClone(good);
    mutate(manifest);
    delete manifest.revision;
    // Rehash both identities so invalid metadata, not an obsolete digest, is rejected.
    const {schema,version,assetId,name,representations,assemblies} = manifest;
    manifest.contentRevision = sha256(canonicalFixture({
      schema,version,assetId,name,representations:representations.map(({chunks,...rep})=>rep),assemblies
    }));
    manifest.revision = sha256(canonicalFixture(manifest));
    await rejected(Buffer.from(canonicalFixture(manifest)+'\n'));
  }
});
