/** Recheck the real, previously generated three-plant semantic archive:
 * node scripts/morphiv-portable-reader-proof.mjs /path/to/plants-edited.morphiv
 * node scripts/morphiv-portable-reader-proof.mjs /path/to/plants-edited.morphiv --browser /path/to/chromium
 * The optional browser pass serves only the reader and archive resources on loopback.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { openMorphivArchive } from './morphiv-portable-reader.mjs';

const [archivePath, browserFlag, executablePath] = process.argv.slice(2);
assert(archivePath && (!browserFlag || browserFlag === '--browser'),
  'Usage: morphiv-portable-reader-proof.mjs ARCHIVE [--browser CHROMIUM_EXECUTABLE]');
const archive = path.resolve(archivePath);
const permitted = /^(manifest\.json|blobs\/[a-f0-9]{64})$/;
const expected = {
  archiveRevision: '0c4aff4f27e40c4bebf4d0212751bd6978119a973acc85d842214dc09a2df10e',
  semanticRevision: '2bddbb2f6026c98eba769a2e3e464a31d932ad9da2e1800bcff27643d6547ba4',
  sourceIds: ['japanese-laceleaf-maple', 'eastern-white-pine', 'douglas-iris'],
  operations: ['sculpt', 'set-transform', 'set-height', 'material', 'bend', 'set-transform', 'set-height', 'material', 'material', 'set-transform', 'set-height', 'material'],
  representations: [
    { id: 'semantic', bytes: 3276, sha256: '4c4ee24821296750c01dae3d86a6db6df4a4032f5a1b8d7df2e612f657beb07e' },
    { id: 'source-japanese-laceleaf-maple', bytes: 5260600, sha256: 'd44e031434915d8a41f90164546e40a0c9bf57649169d76df96b13a1d14b0c5d' },
    { id: 'source-eastern-white-pine', bytes: 2614696, sha256: '1f0cd902f7520051b129ace5394c7aec884993cf52ca1f5100d9bccdccfc8696' },
    { id: 'source-douglas-iris', bytes: 2055968, sha256: '420da1ca8cf92571992507a4954952643ac852a152f1fa11a6403fe55fc80c71' },
    { id: 'master', bytes: 9931888, sha256: '185f1a9fbacf94d41a0c11e2c6098abbf5ca04e464324549bca8477c798986f5' }
  ]
};

const fileFor = relative => {
  assert.match(relative, permitted);
  return path.join(archive, relative);
};
const load = async (relative, limit) => {
  const file = fileFor(relative);
  const info = await stat(file);
  assert(info.isFile() && info.size <= limit, 'Archive file exceeds loader limit');
  return Readable.toWeb(createReadStream(file));
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

const opened = await openMorphivArchive(load);
const nodeReceipt = {
  archiveRevision: opened.manifest.revision,
  semanticRevision: opened.document.revision,
  sourceIds: opened.activeSourceIds,
  operations: opened.document.operations.map(operation => operation.kind),
  representations: await opened.verifyAll()
};
assert.deepEqual(nodeReceipt, expected);

// Check receipt hashes against the raw bytes produced by the independent reader.
const master = await opened.restore('master');
assert.equal(hash(master), expected.representations.at(-1).sha256);
const masterRep = opened.manifest.representations.find(rep => rep.id === 'master');
const targetHash = masterRep.chunks.find(chunk => opened.manifest.blobs[chunk.hash].codec === 'gzip').hash;
const targetPath = 'blobs/' + targetHash;
const corruptLoader = async (relative, limit) => {
  if (relative !== targetPath) return load(relative, limit);
  const bytes = await readFile(fileFor(relative));
  bytes[0] ^= 1;
  return bytes;
};
const corruptArchive = await openMorphivArchive(corruptLoader);
await assert.rejects(corruptArchive.restore('master'), /Encoded blob hash integrity/);

const oversizedArchive = await openMorphivArchive(async (relative, limit) => {
  if (relative !== targetPath) return load(relative, limit);
  return new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(limit + 1)); controller.close(); } });
});
await assert.rejects(oversizedArchive.restore('master'), /Resource length exceeds limit/);

const manifestBytes = await readFile(fileFor('manifest.json'));
const altered = manifestBytes.toString('utf8').replace(opened.manifest.name, 'changed-name');
await assert.rejects(openMorphivArchive(relative => relative === 'manifest.json' ? new TextEncoder().encode(altered) : load(relative, Number.MAX_SAFE_INTEGER)), /revision integrity/);

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function signedManifest(change) {
  const changed = JSON.parse(manifestBytes);
  change(changed);
  const { schema, version, assetId, name, representations } = changed;
  changed.contentRevision = hash(canonical({ schema, version, assetId, name,
    representations: representations.map(({ chunks, ...metadata }) => metadata), assemblies: [] }));
  delete changed.revision;
  changed.revision = hash(canonical(changed));
  return new TextEncoder().encode(canonical(changed) + '\n');
}

// Re-sign metadata so the unsupported codec rejection cannot be attributed to
// the outer manifest digest. The original package is never modified.
const changed = signedManifest(manifest => { manifest.blobs[targetHash].codec = 'brotli'; });
let unexpectedBlobReads = 0;
await assert.rejects(openMorphivArchive(relative => {
  if (relative === 'manifest.json') return changed;
  unexpectedBlobReads++;
  throw new Error('Unexpected blob read');
}), /Unsupported Morphiv codec: brotli/);
assert.equal(unexpectedBlobReads, 0);

// A signed change to the active source list still conflicts with the semantic
// document. A different master SHA cannot match its restored bytes.
const changedBinding = signedManifest(manifest => {
  manifest.representations.find(rep => rep.id === 'master').evidence.sourceIds.pop();
});
await assert.rejects(openMorphivArchive((relative, limit) => relative === 'manifest.json' ? changedBinding : load(relative, limit)),
  /Archive master source binding mismatch/);
const changedRepresentationHash = signedManifest(manifest => {
  manifest.representations.find(rep => rep.id === 'master').sha256 = '0'.repeat(64);
});
const alteredRepresentation = await openMorphivArchive((relative, limit) => relative === 'manifest.json' ? changedRepresentationHash : load(relative, limit));
await assert.rejects(alteredRepresentation.restore('master'), /Representation hash integrity/);

// Author a valid gzip payload whose expanded size is one byte over the bound.
// Its encoded hash and manifest metadata are consistent with the payload.
const rawLimit = opened.manifest.blobs[targetHash].rawBytes;
const expanded = gzipSync(new Uint8Array(rawLimit + 1));
assert(expanded.length < rawLimit, 'Choose a gzip blob large enough for the decoded-size test');
const changedGzip = signedManifest(manifest => {
  const blob = manifest.blobs[targetHash];
  blob.encodedBytes = expanded.length;
  blob.encodedSha256 = hash(expanded);
});
const oversizedDecoded = await openMorphivArchive((relative, limit) => {
  if (relative === 'manifest.json') return changedGzip;
  if (relative === targetPath) return expanded;
  return load(relative, limit);
});
await assert.rejects(oversizedDecoded.restore('master'), /Resource length exceeds limit/);

console.log(JSON.stringify({ runtime: process.version, ...nodeReceipt, tamperedBlobRejected: true, oversizedBlobRejected: true,
  changedManifestRejected: true, unsupportedCodecRejected: true, semanticBindingRejected: true,
  changedRepresentationHashRejected: true, oversizedDecodedBlobRejected: true }, null, 2));

if (browserFlag) {
  const { chromium } = await import('playwright-core');
  const reader = await readFile(new URL('./morphiv-portable-reader.mjs', import.meta.url));
  const server = createServer(async (request, response) => {
    try {
      if (request.url === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Morphiv portable proof</title>');
      } else if (request.url === '/reader.mjs') {
        response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(reader);
      } else if (request.url?.startsWith('/archive/')) {
        const file = fileFor(request.url.slice('/archive/'.length));
        const info = await stat(file);
        assert(info.isFile());
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size });
        const stream = createReadStream(file);
        stream.on('error', () => response.destroy());
        response.on('close', () => stream.destroy());
        stream.pipe(response);
      } else response.writeHead(404).end();
    } catch { response.writeHead(404).end(); }
  });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const browserReceipt = await page.evaluate(async targetPath => {
      const { openMorphivArchive } = await import('/reader.mjs');
      const load = async relative => {
        const response = await fetch('/archive/' + relative, { redirect: 'error' });
        if (!response.ok || !response.body) throw new Error('Archive request failed');
        return response.body;
      };
      const archive = await openMorphivArchive(load);
      const receipt = {
        archiveRevision: archive.manifest.revision,
        semanticRevision: archive.document.revision,
        sourceIds: archive.activeSourceIds,
        operations: archive.document.operations.map(operation => operation.kind),
        representations: await archive.verifyAll()
      };
      const damaged = await openMorphivArchive(async relative => {
        const stream = await load(relative);
        if (relative !== targetPath) return stream;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        bytes[0] ^= 1;
        return bytes;
      });
      let tamperedBlobRejected = false;
      try { await damaged.restore('master'); }
      catch (error) { tamperedBlobRejected = /Encoded blob hash integrity/.test(String(error)); }
      return { secureContext: globalThis.isSecureContext, receipt, tamperedBlobRejected };
    }, targetPath);
    assert.equal(browserReceipt.secureContext, true);
    assert.equal(browserReceipt.tamperedBlobRejected, true);
    assert.deepEqual(browserReceipt.receipt, expected);
    console.log(JSON.stringify({ runtime: `Chromium ${browser.version()}`, secureContext: true,
      ...browserReceipt.receipt, tamperedBlobRejected: true }, null, 2));
  } finally {
    try { await browser?.close(); }
    finally { await new Promise(resolve => server.close(resolve)); }
  }
}
