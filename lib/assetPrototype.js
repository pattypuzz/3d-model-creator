const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { TextDecoder } = require('node:util');

const VERSION = 1;
const SCHEMA = 'iscape-asset-prototype-v1';
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_CHUNKS = 100000;
const MAX_REPRESENTATIONS = 512;
const HASH = /^[a-f0-9]{64}$/;
const FORMATS = new Set(['glb', 'gltf', 'usd', 'usda', 'usdc', 'usdz', 'dae', 'fbx', 'obj', 'mtl',
  'ply', 'stl', 'abc', 'blend', '3mf', 'step', 'iges', 'ifc', 'png', 'jpg', 'jpeg', 'webp', 'ktx2', 'exr', 'bin']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function validHash(value) {
  return typeof value === 'string' && HASH.test(value);
}

function boundedInteger(value, max = MAX_BYTES) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

// Sorted keys, explicit JSON values, and no dependence on object insertion order.
function canonical(value, depth = 0) {
  requireValid(depth <= 32, 'Manifest metadata is too deeply nested');
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) {
    requireValid(value.length <= MAX_CHUNKS, 'Manifest array is too long');
    return '[' + Array.from(value, item => canonical(item, depth + 1)).join(',') + ']';
  }
  requireValid(isRecord(value), 'Manifest metadata must contain only JSON values');
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}';
}

function validLabel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096;
}

function glbSegments(bytes) {
  requireValid(bytes.length >= 20 && bytes.readUInt32LE(0) === 0x46546c67 &&
    bytes.readUInt32LE(4) === 2 && bytes.readUInt32LE(8) === bytes.length, 'Invalid GLB v2 header');
  const segments = [{ kind: 'header', bytes: bytes.subarray(0, 12) }];
  let offset = 12;
  let document;
  let hasBinary = false;
  while (offset < bytes.length) {
    requireValid(offset + 8 <= bytes.length, 'Truncated GLB chunk header');
    const length = bytes.readUInt32LE(offset);
    const type = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    requireValid(length % 4 === 0 && end <= bytes.length, 'Invalid GLB chunk length');
    const data = bytes.subarray(start, end);
    requireValid(document || type === 0x4e4f534a, 'GLB JSON must be the first chunk');
    segments.push({ kind: 'chunk-header', bytes: bytes.subarray(offset, start) });
    if (type === 0x4e4f534a) {
      requireValid(!document, 'Duplicate GLB JSON chunk');
      requireValid(length <= MAX_MANIFEST, 'GLB JSON is too large');
      try { document = JSON.parse(utf8.decode(data)); } catch { throw new Error('Invalid GLB JSON'); }
      requireValid(isRecord(document) && document.asset?.version === '2.0', 'Invalid glTF v2 document');
      const buffers = document.buffers ?? [];
      const views = document.bufferViews ?? [];
      requireValid(Array.isArray(buffers) && buffers.length <= 1 && Array.isArray(views) &&
        views.length <= MAX_CHUNKS, 'Expected a self-contained GLB with at most one buffer');
      for (const buffer of buffers) {
        requireValid(isRecord(buffer) && !Object.hasOwn(buffer, 'uri') &&
          boundedInteger(buffer.byteLength), 'Invalid or external GLB buffer');
      }
      const images = document.images ?? [];
      requireValid(Array.isArray(images), 'Invalid GLB images');
      for (const image of images) {
        requireValid(isRecord(image) && (!Object.hasOwn(image, 'uri') ||
          (typeof image.uri === 'string' && image.uri.startsWith('data:'))), 'External GLB image');
      }
      segments.push({ kind: 'json', bytes: data });
    } else if (type === 0x004e4942) {
      requireValid(!hasBinary && segments.length === 4, 'GLB BIN must follow JSON and occur once');
      hasBinary = true;
      const buffer = document.buffers?.[0];
      requireValid(buffer && buffer.byteLength <= length && length - buffer.byteLength <= 3,
        'GLB BIN and buffer length mismatch');
      requireValid(data.subarray(buffer.byteLength).every(byte => byte === 0), 'Invalid GLB BIN padding');
      const ranges = (document.bufferViews ?? []).map((view, index) => {
        requireValid(isRecord(view) && view.buffer === 0, `Invalid GLB bufferView ${index}`);
        const start = view.byteOffset ?? 0;
        requireValid(boundedInteger(start) && boundedInteger(view.byteLength) && view.byteLength > 0 &&
          start + view.byteLength <= buffer.byteLength, `Invalid GLB bufferView range ${index}`);
        return { start, end: start + view.byteLength };
      }).sort((left, right) => left.start - right.start || left.end - right.end);
      let cursor = 0;
      let previous;
      for (const range of ranges) {
        // Exact aliases share one range. Partial overlaps cannot form disjoint full views.
        if (previous && range.start === previous.start && range.end === previous.end) continue;
        requireValid(range.start >= cursor, 'Overlapping GLB bufferView ranges');
        if (range.start > cursor) segments.push({ kind: 'gap', bytes: data.subarray(cursor, range.start) });
        segments.push({ kind: 'bufferView', bytes: data.subarray(range.start, range.end) });
        cursor = range.end;
        previous = range;
      }
      if (cursor < data.length) segments.push({ kind: 'gap', bytes: data.subarray(cursor) });
    } else {
      segments.push({ kind: 'opaque-chunk', bytes: data });
    }
    requireValid(segments.length <= MAX_CHUNKS, 'Too many GLB segments');
    offset = end;
  }
  requireValid(hasBinary || !(document.buffers?.length || document.bufferViews?.length), 'GLB missing BIN chunk');
  return segments.filter(segment => segment.bytes.length > 0);
}

// A dependency link records ownership only. Restoration never reads the URI or creates that path.
function isRelativeUri(uri) {
  if (!validLabel(uri) || /[\\:?#]/.test(uri)) return false;
  try {
    const decoded = decodeURIComponent(uri);
    return !/[\\:?#\u0000-\u001f]/.test(decoded) && decoded.split('/').every(part => part && part !== '.' && part !== '..');
  } catch { return false; }
}

function decompose(format, bytes) {
  requireValid(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_BYTES,
    'Representation bytes must be a nonempty, bounded Buffer');
  requireValid(FORMATS.has(format), 'Unsupported representation format');
  return format === 'glb' ? glbSegments(bytes) : [{ kind: 'opaque', bytes }];
}

function ensureDirectory(directory) {
  const stat = fs.lstatSync(directory);
  requireValid(stat.isDirectory() && !stat.isSymbolicLink(), 'Prototype path must be a regular directory');
}

function readRegularFile(file, maxBytes, exactBytes) {
  const entry = fs.lstatSync(file);
  requireValid(entry.isFile() && !entry.isSymbolicLink(), 'Prototype blob or manifest must be a regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireValid(stat.isFile() && stat.dev === entry.dev && stat.ino === entry.ino && stat.size <= maxBytes && (exactBytes === undefined || stat.size === exactBytes),
      'Invalid prototype file size or type');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      requireValid(count > 0, 'Truncated prototype file');
      offset += count;
    }
    requireValid(fs.readSync(fd, Buffer.alloc(1), 0, 1, null) === 0, 'Prototype file grew during read');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function blobPath(directory, hash) {
  requireValid(validHash(hash), 'Invalid blob hash');
  return path.join(directory, 'blobs', hash);
}

function prototypeRevision(manifest) {
  const { revision, ...metadata } = manifest;
  return sha256(canonical(metadata));
}

function createPrototype(directory, input, { compress = true, codec: compressionCodec = 'gzip' } = {}) {
  requireValid(compressionCodec === 'gzip' || compressionCodec === 'brotli', 'Unsupported compression codec');
  requireValid(isRecord(input) && validLabel(input.assetId) && validLabel(input.name), 'Invalid asset identity');
  requireValid(Array.isArray(input.representations) && input.representations.length > 0 &&
    input.representations.length <= MAX_REPRESENTATIONS, 'Invalid representation count');
  const blobs = Object.create(null);
  const encodedBlobs = new Map();
  const ids = new Set();
  const representations = input.representations.map(rep => {
    requireValid(isRecord(rep) && validLabel(rep.id) && !ids.has(rep.id), 'Invalid or duplicate representation ID');
    ids.add(rep.id);
    requireValid(rep.state !== undefined && (validLabel(rep.state) || isRecord(rep.state)), 'Invalid representation state');
    requireValid(rep.role === undefined || validLabel(rep.role), 'Invalid representation role');
    requireValid(rep.evidence === undefined || isRecord(rep.evidence), 'Invalid representation evidence');
    const chunks = decompose(rep.format, rep.bytes).map(({ kind, bytes }) => {
      const hash = sha256(bytes);
      if (!Object.hasOwn(blobs, hash)) {
        let encoded = bytes;
        let codec = 'identity';
        if (compress) {
          const candidate = compressionCodec === 'gzip' ? zlib.gzipSync(bytes, { level: 6, mtime: 0 }) :
            zlib.brotliCompressSync(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
          // Normalize the gzip OS field across platforms (mtime is already zero).
          if (compressionCodec === 'gzip') candidate[9] = 255;
          if (candidate.length < bytes.length) {
            encoded = candidate;
            codec = compressionCodec;
          }
        }
        blobs[hash] = { rawBytes: bytes.length, encodedBytes: encoded.length, codec, encodedSha256: sha256(encoded) };
        encodedBlobs.set(hash, encoded);
      }
      return { kind, hash };
    });
    return {
      id: rep.id, state: rep.state, role: rep.role ?? 'unknown', hold: rep.hold === undefined ? 'unknown' : rep.hold,
      format: rep.format, validation: rep.format === 'glb' ? 'glb-layout' : 'opaque-byte-integrity',
      dependencies: rep.dependencies ?? [], byteProvenance: 'exact-input', sha256: sha256(rep.bytes), rawBytes: rep.bytes.length,
      evidence: { source: 'unknown', quality: 'unknown', semanticProvenance: 'unknown', animationProvenance: 'unknown', ...rep.evidence },
      chunks
    };
  });
  const manifest = { schema: SCHEMA, version: VERSION, assetId: input.assetId, name: input.name, representations, blobs };
  manifest.revision = prototypeRevision(manifest);
  const encodedManifest = Buffer.from(canonical(manifest) + '\n');
  requireValid(encodedManifest.length <= MAX_MANIFEST, 'Prototype manifest is too large');
  validateManifest(manifest);
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
  ensureDirectory(directory);
  requireValid(fs.readdirSync(directory).length === 0, 'Prototype destination must be empty');
  fs.mkdirSync(path.join(directory, 'blobs'));
  for (const [hash, bytes] of encodedBlobs) fs.writeFileSync(blobPath(directory, hash), bytes, { flag: 'wx' });
  fs.writeFileSync(path.join(directory, 'manifest.json'), encodedManifest, { flag: 'wx' });
  return manifest;
}

function validateManifest(manifest) {
  requireValid(isRecord(manifest) && manifest.schema === SCHEMA && manifest.version === VERSION && validLabel(manifest.assetId) &&
    validLabel(manifest.name) && isRecord(manifest.blobs) && validHash(manifest.revision) &&
    Array.isArray(manifest.representations) && manifest.representations.length > 0 &&
    manifest.representations.length <= MAX_REPRESENTATIONS, 'Invalid prototype manifest');
  requireValid(manifest.revision === prototypeRevision(manifest), 'Prototype revision mismatch');
  const allHashes = Object.keys(manifest.blobs);
  requireValid(allHashes.length <= MAX_CHUNKS, 'Too many prototype blobs');
  for (const hash of allHashes) {
    const blob = manifest.blobs[hash];
    requireValid(validHash(hash) && isRecord(blob) && boundedInteger(blob.rawBytes) && blob.rawBytes > 0 &&
      boundedInteger(blob.encodedBytes) && blob.encodedBytes > 0 && validHash(blob.encodedSha256) &&
      ((blob.codec === 'identity' && blob.encodedBytes === blob.rawBytes && blob.encodedSha256 === hash) ||
       (['gzip', 'brotli'].includes(blob.codec) && blob.encodedBytes < blob.rawBytes)), 'Invalid prototype blob metadata');
  }
  const ids = new Set();
  const referenced = new Set();
  const dependencyLinks = [];
  const kinds = new Set(['header', 'chunk-header', 'json', 'bufferView', 'gap', 'opaque-chunk', 'opaque']);
  for (const rep of manifest.representations) {
    requireValid(isRecord(rep) && validLabel(rep.id) && !ids.has(rep.id) && validLabel(rep.role) &&
      (validLabel(rep.state) || isRecord(rep.state)) && rep.hold !== undefined && FORMATS.has(rep.format) &&
      rep.validation === (rep.format === 'glb' ? 'glb-layout' : 'opaque-byte-integrity') &&
      Array.isArray(rep.dependencies) && rep.dependencies.length <= MAX_REPRESENTATIONS &&
      validHash(rep.sha256) && rep.byteProvenance === 'exact-input' && boundedInteger(rep.rawBytes) && rep.rawBytes > 0 &&
      isRecord(rep.evidence) && ['source', 'quality', 'semanticProvenance', 'animationProvenance'].every(key => Object.hasOwn(rep.evidence, key)) &&
      Array.isArray(rep.chunks) && rep.chunks.length > 0 && rep.chunks.length <= MAX_CHUNKS,
      'Invalid or duplicate prototype representation');
    ids.add(rep.id);
    const uris = new Set();
    for (const link of rep.dependencies) {
      requireValid(isRecord(link) && isRelativeUri(link.uri) && !uris.has(decodeURIComponent(link.uri)) &&
        validLabel(link.representationId) && link.representationId !== rep.id, 'Invalid prototype dependency link');
      uris.add(decodeURIComponent(link.uri));
      dependencyLinks.push(link);
    }
    let total = 0;
    for (const chunk of rep.chunks) {
      requireValid(isRecord(chunk) && validHash(chunk.hash) &&
        kinds.has(chunk.kind) && Object.hasOwn(manifest.blobs, chunk.hash), 'Invalid prototype chunk reference');
      referenced.add(chunk.hash);
      total += manifest.blobs[chunk.hash].rawBytes;
      requireValid(total <= rep.rawBytes, 'Prototype representation length exceeds declared length');
    }
    requireValid(total === rep.rawBytes, 'Prototype representation length mismatch');
  }
  requireValid(dependencyLinks.every(link => ids.has(link.representationId)), 'Missing prototype dependency representation');
  requireValid(referenced.size === allHashes.length, 'Unreferenced prototype blob metadata');
}

function loadPrototype(directory) {
  ensureDirectory(directory);
  ensureDirectory(path.join(directory, 'blobs'));
  const encoded = readRegularFile(path.join(directory, 'manifest.json'), MAX_MANIFEST);
  const manifest = JSON.parse(utf8.decode(encoded));
  validateManifest(manifest);
  requireValid(encoded.equals(Buffer.from(canonical(manifest) + '\n')), 'Prototype manifest is not canonical');
  return manifest;
}

function restoreRepresentation(directory, id) {
  const manifest = loadPrototype(directory);
  const rep = manifest.representations.find(item => item.id === id);
  requireValid(rep, 'Unknown representation ID');
  const restored = Buffer.alloc(rep.rawBytes);
  let offset = 0;
  for (const { hash } of rep.chunks) {
    const blob = manifest.blobs[hash];
    const encoded = readRegularFile(blobPath(directory, hash), MAX_BYTES, blob.encodedBytes);
    requireValid(sha256(encoded) === blob.encodedSha256, 'Encoded blob hash mismatch');
    const options = { maxOutputLength: blob.rawBytes };
    const raw = blob.codec === 'gzip' ? zlib.gunzipSync(encoded, options) :
      blob.codec === 'brotli' ? zlib.brotliDecompressSync(encoded, options) : encoded;
    requireValid(raw.length === blob.rawBytes && sha256(raw) === hash, 'Raw blob hash or length mismatch');
    raw.copy(restored, offset);
    offset += raw.length;
  }
  requireValid(sha256(restored) === rep.sha256, 'Restored representation hash mismatch');
  // Verify the declared chunk boundaries and kinds against the restored standard file.
  const expected = decompose(rep.format, restored).map(({ kind, bytes }) => ({ kind, hash: sha256(bytes) }));
  requireValid(canonical(expected) === canonical(rep.chunks), 'Restored representation chunk layout mismatch');
  return restored;
}

function prototypeStats(directory) {
  const manifest = loadPrototype(directory);
  const blobs = Object.values(manifest.blobs);
  const rawBytes = manifest.representations.reduce((total, rep) => total + rep.rawBytes, 0);
  const uniqueRawBytes = blobs.reduce((total, blob) => total + blob.rawBytes, 0);
  const encodedBytes = blobs.reduce((total, blob) => total + blob.encodedBytes, 0);
  const manifestBytes = fs.statSync(path.join(directory, 'manifest.json')).size;
  return { rawBytes, uniqueRawBytes, encodedBytes, manifestBytes, totalBytes: encodedBytes + manifestBytes,
    representations: manifest.representations.length, uniqueBlobs: blobs.length };
}

function selectRepresentation(directory, request) {
  const manifest=loadPrototype(directory);
  const profiles = {web:'glb',android:'glb',windows:'glb',macos:'glb','ios-ar':'usdz',cutout:'png'};
  requireValid(isRecord(request) && (validLabel(request.state) || isRecord(request.state)), 'An exact state is required');
  if (request.target!==undefined) requireValid(Object.hasOwn(profiles,request.target) && (request.format===undefined || request.format===profiles[request.target]), 'Conflicting or unsupported target profile');
  const format=request.format ?? profiles[request.target];
  requireValid(FORMATS.has(format), 'Unsupported target or format');
  const matches=manifest.representations.filter(rep=>canonical(rep.state)===canonical(request.state) &&
    rep.format===format && (request.role===undefined || rep.role===request.role));
  requireValid(matches.length===1, matches.length ? 'Ambiguous representation' : 'Requested representation is unavailable');
  return {...matches[0], status:'research-preview'};
}

module.exports = { createPrototype, loadPrototype, restoreRepresentation, prototypeStats, selectRepresentation };
