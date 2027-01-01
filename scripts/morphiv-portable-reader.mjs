/** Independent, read-only Morphiv semantic v1 archive reader for Web API runtimes.
 * The loader receives package-relative paths and a byte limit and returns a
 * Uint8Array or a ReadableStream of bytes. No Node, Electron, or renderer APIs.
 * Integrity and semantic bindings are verified here. Materialization of the
 * typed recipe, source inventory validation, and rendering remain separate.
 */
const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_MODEL = 256 * 1024 * 1024;
const MAX_CHUNKS = 100000;
const MAX_SOURCES = 510;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CHUNK_KINDS = new Set(['header', 'chunk-header', 'json', 'bufferView', 'gap', 'opaque-chunk', 'opaque']);
const OPERATION_KINDS = new Set(['set-transform', 'set-height', 'bend', 'sculpt', 'uv-transform', 'material', 'rename',
  'set-animation-duration', 'remove-source', 'group', 'ungroup']);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => typeof value === 'string' && HASH.test(value);
const id = value => typeof value === 'string' && ID.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 4096;
const positiveBytes = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;

function canonical(value, depth = 0) {
  check(depth <= 32, 'JSON metadata nesting exceeds limit');
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) {
    check(value.length <= MAX_CHUNKS, 'JSON metadata array exceeds limit');
    return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']';
  }
  check(record(value), 'Invalid JSON metadata');
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}';
}

async function digest(bytes) {
  check(globalThis.crypto?.subtle, 'Web Crypto SHA-256 requires a secure context');
  const result = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  return Array.from(result, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function jsonDigest(value) {
  return digest(encoder.encode(canonical(value)));
}

async function readBounded(input, limit, exact = undefined) {
  if (input instanceof Uint8Array) {
    check(input.byteLength <= limit && (exact === undefined || input.byteLength === exact), 'Resource length differs or exceeds limit');
    return new Uint8Array(input);
  }
  check(typeof input?.getReader === 'function', 'Loader must return bytes or a readable byte stream');
  const reader = input.getReader();
  // Use a bounded contiguous buffer so a stream of tiny pieces cannot create
  // unbounded per-piece allocation overhead. Start small until data arrives.
  let bytes = new Uint8Array(Math.min(limit, 64 * 1024));
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      check(value instanceof Uint8Array && value.byteLength <= limit - total, 'Resource length exceeds limit');
      if (value.byteLength === 0) continue;
      if (total + value.byteLength > bytes.byteLength) {
        const expanded = new Uint8Array(Math.min(limit, Math.max(bytes.byteLength * 2, total + value.byteLength)));
        expanded.set(bytes.subarray(0, total));
        bytes = expanded;
      }
      bytes.set(value, total);
      total += value.byteLength;
    }
    check(exact === undefined || total === exact, 'Resource length differs from manifest');
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return bytes.subarray(0, total);
}

async function parseCanonical(bytes, newline, kind) {
  const source = decoder.decode(bytes);
  const value = JSON.parse(source);
  check(record(value) && source === canonical(value) + (newline ? '\n' : ''), `${kind} is not canonical JSON`);
  const { revision, ...metadata } = value;
  check(hash(revision) && await jsonDigest(metadata) === revision, `${kind} revision integrity check failed`);
  return value;
}

function validHold(hold) {
  return label(hold) && hold.trim().length > 0 ||
    record(hold) && label(hold.status) && hold.status.trim().length > 0 && label(hold.reason) && hold.reason.trim().length > 0;
}

async function readManifest(load) {
  const bytes = await readBounded(await load('manifest.json', MAX_MANIFEST), MAX_MANIFEST);
  const manifest = await parseCanonical(bytes, true, 'Manifest');
  check(manifest.schema === 'iscape-asset-prototype-v1' && manifest.version === 1 && id(manifest.assetId) && label(manifest.name) &&
    (manifest.chunking === undefined || ['view-v1', 'cdc-v1', 'hybrid-v1', 'physical-hybrid-v1', 'physical-hybrid-v2'].includes(manifest.chunking)) &&
    Array.isArray(manifest.representations) && manifest.representations.length >= 3 && manifest.representations.length <= MAX_SOURCES + 2 &&
    record(manifest.blobs) && manifest.assemblies === undefined, 'Unsupported Morphiv semantic archive manifest');
  const blobEntries = Object.entries(manifest.blobs);
  check(blobEntries.length > 0 && blobEntries.length <= MAX_CHUNKS, 'Invalid blob count');
  for (const [key, blob] of blobEntries) {
    check(hash(key) && record(blob) && hash(blob.encodedSha256) && positiveBytes(blob.rawBytes, MAX_MODEL) &&
      positiveBytes(blob.encodedBytes, MAX_MODEL), 'Invalid blob record');
    check(blob.codec === 'identity' || blob.codec === 'gzip', `Unsupported Morphiv codec: ${String(blob.codec)}`);
    check(blob.codec === 'identity' ? blob.encodedBytes === blob.rawBytes && blob.encodedSha256 === key : blob.encodedBytes < blob.rawBytes,
      'Invalid blob encoding metadata');
  }

  const representations = new Map();
  const referenced = new Set();
  for (const rep of manifest.representations) {
    check(record(rep) && label(rep.id) && !representations.has(rep.id) && label(rep.state) && label(rep.role) && validHold(rep.hold) &&
      (rep.format === 'glb' || rep.format === 'json') && rep.validation === (rep.format === 'glb' ? 'glb-layout' : 'opaque-byte-integrity') &&
      Array.isArray(rep.dependencies) && rep.dependencies.length === 0 && rep.byteProvenance === 'exact-input' && hash(rep.sha256) &&
      positiveBytes(rep.rawBytes, rep.format === 'json' ? MAX_MANIFEST : MAX_MODEL) && record(rep.evidence) &&
      ['source', 'quality', 'semanticProvenance', 'animationProvenance'].every(key => Object.hasOwn(rep.evidence, key)) &&
      Array.isArray(rep.chunks) && rep.chunks.length > 0 && rep.chunks.length <= MAX_CHUNKS, 'Invalid Morphiv representation');
    let length = 0;
    for (const chunk of rep.chunks) {
      check(record(chunk) && hash(chunk.hash) && CHUNK_KINDS.has(chunk.kind) && Object.hasOwn(manifest.blobs, chunk.hash), 'Invalid chunk reference');
      referenced.add(chunk.hash);
      length += manifest.blobs[chunk.hash].rawBytes;
      check(length <= rep.rawBytes, 'Chunk lengths exceed declared representation size');
    }
    check(length === rep.rawBytes, 'Chunk lengths differ from declared representation size');
    if (rep.format === 'json') check(rep.chunks.length === 1 && rep.chunks[0].kind === 'opaque', 'Invalid JSON chunk layout');
    if (rep.format === 'glb') check(rep.chunks[0].kind === 'header' && manifest.blobs[rep.chunks[0].hash].rawBytes === 12,
      'Invalid GLB chunk header layout');
    representations.set(rep.id, rep);
  }
  check(referenced.size === blobEntries.length, 'Manifest contains unreferenced blobs');

  if (manifest.contentRevision !== undefined) {
    const content = { schema: manifest.schema, version: manifest.version, assetId: manifest.assetId, name: manifest.name,
      representations: manifest.representations.map(({ chunks, ...metadata }) => metadata), assemblies: [] };
    check(hash(manifest.contentRevision) && await jsonDigest(content) === manifest.contentRevision, 'Manifest content revision integrity check failed');
  }
  return { manifest, representations };
}

async function decodeBlob(load, blobHash, blob) {
  const encoded = await readBounded(await load('blobs/' + blobHash, blob.encodedBytes), blob.encodedBytes, blob.encodedBytes);
  check(await digest(encoded) === blob.encodedSha256, 'Encoded blob hash integrity check failed');
  let raw = encoded;
  if (blob.codec === 'gzip') {
    check(typeof DecompressionStream === 'function', 'gzip DecompressionStream is unavailable');
    raw = await readBounded(new Blob([encoded]).stream().pipeThrough(new DecompressionStream('gzip')), blob.rawBytes, blob.rawBytes);
  }
  check(raw.byteLength === blob.rawBytes && await digest(raw) === blobHash, 'Decoded blob hash integrity check failed');
  return raw;
}

function checkGlbEnvelope(bytes, chunks, blobs) {
  check(bytes.byteLength >= 20, 'Truncated GLB');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  check(view.getUint32(0, true) === 0x46546c67 && view.getUint32(4, true) === 2 && view.getUint32(8, true) === bytes.byteLength,
    'Invalid GLB v2 header');
  // Check package spans against standard file chunk boundaries. Internal
  // bufferView partitioning and source inventory inspection are left to a materializer.
  let index = 1;
  let offset = 12;
  let first = true;
  let hasBin = false;
  while (offset < bytes.byteLength) {
    const declaration = chunks[index++];
    check(offset + 8 <= bytes.byteLength && declaration?.kind === 'chunk-header' && blobs[declaration.hash].rawBytes === 8,
      'Invalid GLB chunk header span');
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const end = offset + 8 + length;
    check(length % 4 === 0 && end <= bytes.byteLength, 'Invalid GLB chunk length');
    if (first) check(type === 0x4e4f534a && length > 0, 'GLB JSON must be the first chunk');
    else check(type !== 0x4e4f534a && (type !== 0x004e4942 || (!hasBin && offset === 20 + view.getUint32(12, true))), 'Invalid GLB chunk order');
    if (type === 0x004e4942) hasBin = true;
    offset += 8;
    while (offset < end) {
      const span = chunks[index++];
      const kinds = first ? ['json'] : type === 0x004e4942 ? ['bufferView', 'gap', 'opaque-chunk'] : ['opaque-chunk'];
      check(span && kinds.includes(span.kind), 'Invalid GLB data span');
      const spanLength = blobs[span.hash].rawBytes;
      check(offset + spanLength <= end && (!first || spanLength === length), 'GLB span crosses chunk boundary');
      offset += spanLength;
    }
    first = false;
  }
  check(index === chunks.length, 'Unexpected trailing GLB spans');
}

function equalJson(left, right) {
  return left !== undefined && right !== undefined && canonical(left) === canonical(right);
}

function verifySemanticBindings(document, manifest, representations) {
  check(document.schema === 'morphiv-semantic-v1' && document.version === 1 && document.units === 'm' && document.coordinateSystem === 'gltf-y-up' &&
    document.id === manifest.assetId && document.name === manifest.name && ['plant', 'hardscape', 'scene', 'other'].includes(document.kind) &&
    typeof document.description === 'string' && document.description.length <= 16384 && Array.isArray(document.sources) &&
    document.sources.length > 0 && document.sources.length <= MAX_SOURCES && Array.isArray(document.operations) && document.operations.length <= 10000,
    'Invalid Morphiv semantic document');
  const semantic = representations.get('semantic');
  const master = representations.get('master');
  check(semantic.format === 'json' && semantic.state === 'semantic-master' && semantic.evidence.schema === document.schema &&
    semantic.evidence.revision === document.revision && master?.format === 'glb' && master.state === 'editable-master' &&
    master.evidence.semanticRevision === document.revision && master.evidence.units === document.units &&
    representations.size === document.sources.length + 2, 'Archive semantic binding mismatch');

  const sourceIds = new Set();
  let total = 0;
  for (const source of document.sources) {
    check(record(source) && id(source.id) && !sourceIds.has(source.id) && hash(source.sha256) && label(source.name) && record(source.provenance) &&
      Array.isArray(source.components) && Array.isArray(source.materials), 'Invalid semantic source identity');
    const rep = representations.get('source-' + source.id);
    check(rep?.format === 'glb' && rep.state === 'source' && rep.evidence.sourceId === source.id && rep.evidence.sourceSha256 === source.sha256 &&
      rep.sha256 === source.sha256 && equalJson(rep.evidence.provenance, source.provenance), 'Archive source binding mismatch');
    total += rep.rawBytes;
    check(total <= MAX_MODEL, 'Total semantic source size exceeds limit');
    sourceIds.add(source.id);
  }
  const active = new Set(sourceIds);
  for (const operation of document.operations) {
    // The ordered recipe remains inspectable data. A compatible materializer
    // must validate payloads, target inventories and geometric preconditions.
    check(record(operation) && OPERATION_KINDS.has(operation.kind), 'Unsupported semantic operation kind');
    if (operation.kind === 'remove-source') {
      check(typeof operation.target === 'string' && operation.target.endsWith(':root') && active.delete(operation.target.slice(0, -5)),
        'Invalid semantic source removal');
    }
  }
  const activeIds = [...active];
  check(equalJson(master.evidence.sourceIds, activeIds) &&
    (master.evidence.archivedSourceIds === undefined || equalJson(master.evidence.archivedSourceIds, [...sourceIds])), 'Archive master source binding mismatch');
  return activeIds;
}

/** Open a semantic archive. Exact source and master bytes are independently
 * validated on each restore. verifyAll() verifies every representation. */
export async function openMorphivArchive(load) {
  check(typeof load === 'function', 'A relative resource loader is required');
  const { manifest, representations } = await readManifest(load);
  async function restore(representationId) {
    const rep = representations.get(representationId);
    check(rep, 'Unknown Morphiv representation');
    const restored = new Uint8Array(rep.rawBytes);
    let offset = 0;
    for (const { hash: blobHash } of rep.chunks) {
      const raw = await decodeBlob(load, blobHash, manifest.blobs[blobHash]);
      restored.set(raw, offset);
      offset += raw.byteLength;
    }
    check(offset === rep.rawBytes && await digest(restored) === rep.sha256, 'Representation hash integrity check failed');
    if (rep.format === 'glb') checkGlbEnvelope(restored, rep.chunks, manifest.blobs);
    return restored;
  }
  check(representations.get('semantic')?.format === 'json', 'Archive has no semantic representation');
  const document = await parseCanonical(await restore('semantic'), false, 'Semantic document');
  const activeSourceIds = verifySemanticBindings(document, manifest, representations);
  return {
    manifest: structuredClone(manifest),
    document: structuredClone(document),
    activeSourceIds: [...activeSourceIds],
    restore,
    async verifyAll() {
      const verified = [];
      for (const rep of representations.values()) {
        const bytes = await restore(rep.id);
        verified.push({ id: rep.id, bytes: bytes.length, sha256: rep.sha256 });
      }
      return verified;
    }
  };
}
