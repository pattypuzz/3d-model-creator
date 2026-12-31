const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createPrototype, loadPrototype, restoreRepresentation, prototypeStats } = require('../lib/assetPrototype');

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


test('opaque formats preserve file bytes and explicit dependency and animation evidence', t => {
  const root = temporary(t);
  const input = spec([
    { id: 'scene', state: { clip: 'annual-growth', season: 'spring' }, hold: 'draft', format: 'gltf',
      role: 'source', bytes: Buffer.from('{"buffers":[{"uri":"assets/mesh.bin"}]}'),
      dependencies: [{ uri: 'assets/mesh.bin', representationId: 'geometry' }],
      evidence: { animationProvenance: { status: 'unknown', claimedTrack: 'morph-target' } } },
    { id: 'geometry', state: 'source', format: 'bin', bytes: Buffer.from([0x05, 0x12, 0xff]) },
    ...['usd', 'usda', 'usdc', 'dae', 'fbx', 'obj', 'mtl', 'ply', 'stl', 'abc', '3mf', 'step', 'iges',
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
