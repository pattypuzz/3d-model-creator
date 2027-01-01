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
const DEFAULT_VERIFIED_CACHE_BYTES = 64 * 1024 * 1024;
const PHYSICAL_HYBRID_V1 = 'physical-hybrid-v1';
const PHYSICAL_HYBRID_V2 = 'physical-hybrid-v2';
const MESHOPT = 'EXT_meshopt_compression';
const CHUNKING = new Set(['view-v1', 'cdc-v1', 'hybrid-v1', PHYSICAL_HYBRID_V1, PHYSICAL_HYBRID_V2]);
const CDC_MIN = 16 * 1024;
const CDC_MAX = 128 * 1024;
const CDC_MASK = 0xffff;
// Fixed xorshift32 gear table: stable across hosts and independent of file offsets.
const GEAR = new Uint32Array(256);
let gearSeed = 0x9e3779b9;
for (let index = 0; index < GEAR.length; index++) {
  gearSeed ^= gearSeed << 13;
  gearSeed ^= gearSeed >>> 17;
  gearSeed ^= gearSeed << 5;
  GEAR[index] = gearSeed >>> 0;
}
const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < CRC_TABLE.length; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  CRC_TABLE[index] = value >>> 0;
}
const HASH = /^[a-f0-9]{64}$/;
const FORMATS = new Set(['glb', 'gltf', 'usd', 'usda', 'usdc', 'usdz', 'dae', 'fbx', 'obj', 'mtl',
  'ply', 'stl', 'abc', 'blend', 'reality', '3mf', 'step', 'iges', 'ifc', 'png', 'jpg', 'jpeg', 'webp', 'ktx2', 'exr', 'bin', 'json']);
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

function validHold(value) {
  return (validLabel(value) && value.trim().length > 0) ||
    (isRecord(value) && validLabel(value.status) && value.status.trim().length > 0 &&
      validLabel(value.reason) && value.reason.trim().length > 0);
}

// For meshopt GLBs only, the parent bufferView describes the decoded layout;
// the extension describes the actual compressed byte range. Virtual fallback
// offsets must be validated but are never offsets into the stored BIN.
class PhysicalLayoutError extends Error {}

function physicalMeshoptRanges(document, compressedViews, profile) {
  const checkPhysical = (condition, message) => {
    if (!condition) throw new PhysicalLayoutError(message);
  };
  const buffers = document.buffers;
  const views = document.bufferViews ?? [];
  checkPhysical(!buffers[0].extensions?.[MESHOPT]?.fallback, 'Physical GLB buffer cannot be a meshopt fallback');
  checkPhysical((document.extensionsUsed === undefined || Array.isArray(document.extensionsUsed)) &&
    (document.extensionsRequired === undefined || Array.isArray(document.extensionsRequired)), 'Invalid GLB extension list');
  // v1 retains its original conservative allowlist for existing manifests.
  let unsupported = profile === PHYSICAL_HYBRID_V1 &&
    [...(document.extensionsUsed ?? []), ...(document.extensionsRequired ?? [])].some(name => name !== MESHOPT);
  unsupported ||= buffers.some(buffer => Object.keys(buffer.extensions ?? {}).some(name => name !== MESHOPT));
  const imageViews = new Set();
  for (const image of document.images ?? []) {
    if (image.bufferView === undefined) continue;
    checkPhysical(Number.isSafeInteger(image.bufferView) && image.bufferView >= 0 && image.bufferView < views.length,
      'Invalid GLB image bufferView');
    imageViews.add(image.bufferView);
  }
  const physical = [];
  const virtual = new Map();
  let compressedCount = 0;
  for (const [index, view] of views.entries()) {
    // glbSegments has already checked the parent range and the compressed
    // source's buffer index and physical bounds, including virtual buffers.
    const start = view.byteOffset ?? 0;
    const compression = view.extensions?.[MESHOPT];
    const range = { start, end: start + view.byteLength, noSplit: compressedViews.has(index) || !!compression };
    unsupported ||= Object.keys(view.extensions ?? {}).some(name => name !== MESHOPT);
    if (view.buffer === 0) {
      physical.push({ ...range, type: imageViews.has(index) ? 'image' : 'view' });
    } else {
      const ranges = virtual.get(view.buffer) ?? [];
      ranges.push(range);
      virtual.set(view.buffer, ranges);
      // A virtual image is not an independently recoverable encoded image.
      unsupported ||= imageViews.has(index);
    }
    if (!Object.hasOwn(view.extensions ?? {}, MESHOPT)) continue;
    checkPhysical(isRecord(compression) && (compression.byteOffset === undefined || boundedInteger(compression.byteOffset)),
      `Invalid GLB meshopt source range ${index}`);
    compressedCount++;
    const { count, byteStride: stride, mode } = compression;
    const filter = compression.filter === undefined ? 'NONE' : compression.filter;
    checkPhysical(boundedInteger(count) && count > 0 && boundedInteger(stride, 256) && stride > 0 &&
      count * stride === view.byteLength && (view.byteStride === undefined ||
        (view.byteStride === stride && stride >= 4 && stride <= 252 && stride % 4 === 0)),
      `Invalid GLB meshopt decode shape ${index}`);
    checkPhysical(['ATTRIBUTES', 'TRIANGLES', 'INDICES'].includes(mode) &&
      ['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL'].includes(filter), `Invalid GLB meshopt mode or filter ${index}`);
    if (mode === 'ATTRIBUTES') checkPhysical(stride % 4 === 0, `Invalid GLB meshopt attribute stride ${index}`);
    else checkPhysical((stride === 2 || stride === 4) && filter === 'NONE' && (mode !== 'TRIANGLES' || count % 3 === 0),
      `Invalid GLB meshopt index layout ${index}`);
    if (filter === 'OCTAHEDRAL') checkPhysical(stride === 4 || stride === 8, `Invalid GLB meshopt octahedral stride ${index}`);
    if (filter === 'QUATERNION') checkPhysical(stride === 8, `Invalid GLB meshopt quaternion stride ${index}`);
    if (filter === 'EXPONENTIAL') checkPhysical(stride % 4 === 0, `Invalid GLB meshopt exponential stride ${index}`);
    const compressedStart = compression.byteOffset ?? 0;
    physical.push({ start: compressedStart, end: compressedStart + compression.byteLength, noSplit: true, type: 'meshopt-source' });
  }
  // Additional declared extensions or ambiguous overlapping layouts can be
  // legal. Preserve all physical BIN bytes opaquely rather than inventing a
  // disjoint ownership layout. Malformed ranges were rejected before here.
  if (!compressedCount || unsupported) return null;
  const ordered = ranges => ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  for (const ranges of virtual.values()) {
    if (ordered(ranges).some((range, index) => index > 0 && range.start < ranges[index - 1].end)) return null;
  }
  const disjoint = [];
  for (const range of ordered(physical)) {
    const previous = disjoint.at(-1);
    if (previous && range.start < previous.end) {
      if (previous.start === range.start && previous.end === range.end && previous.type === range.type &&
          previous.noSplit === range.noSplit) continue;
      return null;
    }
    disjoint.push(range);
  }
  // Keep a bounded chunk inventory, including worst-case gaps and headers.
  return 2 * disjoint.length + 5 <= MAX_CHUNKS ? disjoint : null;
}

function glbSegments(bytes, profile = null, onPhysicalMeshopt = null, strictPhysical = true) {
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
      requireValid(Array.isArray(buffers) && buffers.length <= MAX_REPRESENTATIONS && Array.isArray(views) &&
        views.length <= MAX_CHUNKS, 'Invalid self-contained GLB buffer or bufferView list');
      for (const [index, buffer] of buffers.entries()) {
        requireValid(isRecord(buffer) && !Object.hasOwn(buffer, 'uri') &&
          boundedInteger(buffer.byteLength), 'Invalid or external GLB buffer');
        requireValid(index === 0 || (buffer.extensions?.EXT_meshopt_compression?.fallback === true &&
          Array.isArray(document.extensionsRequired) && document.extensionsRequired.includes('EXT_meshopt_compression')),
          'Unsupported additional GLB buffer');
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
      const compressedViews = new Set((document.images ?? []).map(image => image.bufferView));
      for (const mesh of Array.isArray(document.meshes) ? document.meshes : []) {
        for (const primitive of Array.isArray(mesh?.primitives) ? mesh.primitives : []) {
          compressedViews.add(primitive?.extensions?.KHR_draco_mesh_compression?.bufferView);
        }
      }
      let ranges = (document.bufferViews ?? []).map((view, index) => {
        requireValid(isRecord(view) && Number.isSafeInteger(view.buffer) && view.buffer >= 0 &&
          view.buffer < document.buffers.length, `Invalid GLB bufferView ${index}`);
        const start = view.byteOffset === undefined ? 0 : view.byteOffset;
        requireValid(boundedInteger(start) && boundedInteger(view.byteLength) && view.byteLength > 0 &&
          start + view.byteLength <= document.buffers[view.buffer].byteLength, `Invalid GLB bufferView range ${index}`);
        const compression = view.extensions?.EXT_meshopt_compression;
        if (compression || view.buffer > 0) {
          requireValid(isRecord(compression) && compression.buffer === 0 &&
            boundedInteger(compression.byteOffset ?? 0) && boundedInteger(compression.byteLength) &&
            compression.byteLength > 0 && (compression.byteOffset ?? 0) + compression.byteLength <= buffer.byteLength,
            `Invalid GLB meshopt source range ${index}`);
        }
        return { start, end: start + view.byteLength, noSplit: compressedViews.has(index) || !!compression };
      }).sort((left, right) => left.start - right.start || left.end - right.end || Number(right.noSplit) - Number(left.noSplit));
      const physicalProfile = profile && (document.buffers.length > 1 ||
        (document.bufferViews ?? []).some(view => Object.hasOwn(view.extensions ?? {}, MESHOPT)));
      if (physicalProfile) {
        let spans;
        try { spans = physicalMeshoptRanges(document, compressedViews, profile); }
        catch (error) {
          // v2 preserves previously archivable bytes whose decoded meshopt
          // layout cannot be certified. Import preflight remains strict.
          if (strictPhysical || !(error instanceof PhysicalLayoutError)) throw error;
          spans = null;
        }
        if (!spans) {
          segments.push({ kind: 'opaque-chunk', bytes: data });
          offset = end;
          continue;
        }
        ranges = spans;
        onPhysicalMeshopt?.();
      } else {
        // Legacy profiles retain their original opaque-fallback and overlap
        // behavior, so old manifests restore unchanged.
        const overlapping = ranges.some((range, index) => index > 0 && range.start < ranges[index - 1].end &&
          (range.start !== ranges[index - 1].start || range.end !== ranges[index - 1].end));
        if (document.buffers.length > 1 || overlapping) {
          segments.push({ kind: 'opaque-chunk', bytes: data });
          offset = end;
          continue;
        }
      }
      let cursor = 0;
      let previous;
      for (const range of ranges) {
        // Exact aliases share one range. Partial overlaps cannot form disjoint full views.
        if (previous && range.start === previous.start && range.end === previous.end) continue;
        requireValid(range.start >= cursor, 'Overlapping GLB bufferView ranges');
        if (range.start > cursor) segments.push({ kind: 'gap', bytes: data.subarray(cursor, range.start) });
        segments.push({ kind: 'bufferView', bytes: data.subarray(range.start, range.end), noSplit: range.noSplit });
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

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[index]) & 255];
  return (~crc) >>> 0;
}

// USDZ is a stored ZIP archive. This parser only identifies bounded byte spans.
// It never extracts files, resolves names, or makes a USD scene validation claim.
function storedZipSegments(bytes) {
  const check = condition => requireValid(condition, 'Unsupported stored ZIP layout');
  const u16 = offset => bytes.readUInt16LE(offset);
  const u32 = offset => bytes.readUInt32LE(offset);
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65557); offset--) {
    if (u32(offset) === 0x06054b50 && offset + 22 + u16(offset + 20) === bytes.length) {
      end = offset;
      break;
    }
  }
  check(end >= 0);
  const count = u16(end + 10);
  const directorySize = u32(end + 12);
  const directoryStart = u32(end + 16);
  check(u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 8) === count &&
    count > 0 && count < Math.min(0xffff, (MAX_CHUNKS - 1) / 2) && directoryStart + directorySize === end);
  const entries = [];
  const names = new Set();
  let central = directoryStart;
  for (let index = 0; index < count; index++) {
    check(central + 46 <= end && u32(central) === 0x02014b50);
    const flags = u16(central + 8);
    const checksum = u32(central + 16);
    const size = u32(central + 20);
    const nameLength = u16(central + 28);
    const entryEnd = central + 46 + nameLength + u16(central + 30) + u16(central + 32);
    const externalAttributes = u32(central + 38);
    const fileMode = (externalAttributes >>> 16) & 0xf000;
    const local = u32(central + 42);
    check((flags & ~0x0808) === 0 && u16(central + 10) === 0 && size === u32(central + 24) &&
      size <= MAX_BYTES && entryEnd <= end && nameLength > 0 && u16(central + 34) === 0 &&
      !(externalAttributes & 0x10) && (fileMode === 0 || fileMode === 0x8000));
    const nameBytes = bytes.subarray(central + 46, central + 46 + nameLength);
    const name = utf8.decode(nameBytes);
    check(isRelativeUri(name) && !names.has(decodeURIComponent(name)));
    names.add(decodeURIComponent(name));
    check(local + 30 <= directoryStart && u32(local) === 0x04034b50 && u16(local + 6) === flags &&
      u16(local + 8) === 0 && u16(local + 26) === nameLength);
    const payloadStart = local + 30 + nameLength + u16(local + 28);
    const payloadEnd = payloadStart + size;
    check(payloadEnd <= directoryStart && bytes.subarray(local + 30, local + 30 + nameLength).equals(nameBytes));
    let localEnd = payloadEnd;
    if (flags & 8) {
      check((u32(local + 14) === 0 || u32(local + 14) === checksum) &&
        (u32(local + 18) === 0 || u32(local + 18) === size) && (u32(local + 22) === 0 || u32(local + 22) === size));
      const descriptorMatches = offset => offset + 12 <= directoryStart && u32(offset) === checksum &&
        u32(offset + 4) === size && u32(offset + 8) === size;
      if (payloadEnd + 16 <= directoryStart && u32(payloadEnd) === 0x08074b50 && descriptorMatches(payloadEnd + 4)) {
        localEnd += 16;
      } else {
        check(descriptorMatches(payloadEnd));
        localEnd += 12;
      }
    } else {
      check(u32(local + 14) === checksum && u32(local + 18) === size && u32(local + 22) === size);
    }
    entries.push({ local, payloadStart, payloadEnd, localEnd, checksum });
    central = entryEnd;
  }
  check(central === end);
  entries.sort((left, right) => left.local - right.local);
  const spans = [];
  let cursor = 0;
  let previousEnd = 0;
  for (const entry of entries) {
    check(entry.local >= previousEnd && entry.localEnd <= directoryStart);
    check(crc32(bytes.subarray(entry.payloadStart, entry.payloadEnd)) === entry.checksum);
    if (entry.payloadStart > cursor) spans.push({ kind: 'archive-metadata', bytes: bytes.subarray(cursor, entry.payloadStart) });
    if (entry.payloadEnd > entry.payloadStart) spans.push({ kind: 'archive-payload', bytes: bytes.subarray(entry.payloadStart, entry.payloadEnd) });
    cursor = entry.payloadEnd;
    previousEnd = entry.localEnd;
  }
  if (cursor < bytes.length) spans.push({ kind: 'archive-metadata', bytes: bytes.subarray(cursor) });
  return spans;
}

function archiveSegments(bytes) {
  // Unsupported, malformed or unsafe entry structures stay fully opaque.
  try { return storedZipSegments(bytes); } catch { return [{ kind: 'opaque', bytes }]; }
}

// Gear state depends on the recent bytes, so insertion can shift subsequent offsets
// without shifting every boundary. Chunks are bounded; the final tail can be smaller.
function contentDefinedSpans(segment) {
  if (segment.kind !== 'bufferView' || segment.noSplit || segment.bytes.length <= CDC_MIN) return [segment];
  const spans = [];
  let start = 0;
  let hash = 0;
  for (let index = 0; index < segment.bytes.length; index++) {
    hash = ((hash << 1) + GEAR[segment.bytes[index]]) >>> 0;
    const length = index + 1 - start;
    if (length >= CDC_MIN && ((hash & CDC_MASK) === 0 || length >= CDC_MAX)) {
      spans.push({ kind: 'bufferView', bytes: segment.bytes.subarray(start, index + 1) });
      start = index + 1;
      hash = 0;
    }
  }
  if (start < segment.bytes.length) spans.push({ kind: 'bufferView', bytes: segment.bytes.subarray(start) });
  return spans;
}

/** Preflight bytes before import so a source accepted by the editor can be
 * restored with the same self-contained, bounded archive layout rules. */
function validateArchiveGlb(bytes) {
  requireValid(bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= MAX_BYTES,
    'Invalid GLB representation bytes');
  glbSegments(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), PHYSICAL_HYBRID_V2);
}

// Inspect GLB layout only (no CDC, blob hashing or compression). Plain
// assets retain hybrid-v1, while a successfully planned physical meshopt
// representation opts the entire new archive into the distinct profile.
function choosePackingProfile(representations) {
  requireValid(Array.isArray(representations), 'Invalid representation list');
  let eligible = false;
  for (const rep of representations) {
    if (rep?.format !== 'glb') continue;
    requireValid(rep.bytes instanceof Uint8Array && rep.bytes.byteLength > 0 && rep.bytes.byteLength <= MAX_BYTES,
      'Invalid GLB representation bytes');
    const bytes = Buffer.from(rep.bytes.buffer, rep.bytes.byteOffset, rep.bytes.byteLength);
    glbSegments(bytes, PHYSICAL_HYBRID_V2, () => { eligible = true; }, false);
  }
  return eligible ? PHYSICAL_HYBRID_V2 : 'hybrid-v1';
}

function decompose(format, bytes, chunking = 'view-v1') {
  requireValid(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_BYTES,
    'Representation bytes must be a nonempty, bounded Buffer');
  requireValid(FORMATS.has(format), 'Unsupported representation format');
  const physicalProfile = [PHYSICAL_HYBRID_V1, PHYSICAL_HYBRID_V2].includes(chunking) ? chunking : null;
  const segments = format === 'glb' ? glbSegments(bytes, physicalProfile, null, chunking !== PHYSICAL_HYBRID_V2) :
    format === 'usdz' && (chunking === 'hybrid-v1' || physicalProfile) ? archiveSegments(bytes) : [{ kind: 'opaque', bytes }];
  const chunks = format === 'glb' && chunking !== 'view-v1' ? segments.flatMap(contentDefinedSpans) : segments;
  requireValid(chunks.length <= MAX_CHUNKS, 'Too many representation chunks');
  return chunks;
}

function ensureDirectory(directory) {
  const stat = fs.lstatSync(directory);
  requireValid(stat.isDirectory() && !stat.isSymbolicLink(), 'Prototype path must be a regular directory');
  return stat;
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

function prototypeContentRevision(manifest) {
  const { schema, version, assetId, name } = manifest;
  const representations = manifest.representations.map(({ chunks, ...metadata }) => metadata);
  // Content identity is independent of encoded storage layout; both digests are integrity checks, not signatures.
  return sha256(canonical({ schema, version, assetId, name, representations, assemblies: manifest.assemblies ?? [] }));
}

function finiteVector(value, size) {
  return Array.isArray(value) && value.length === size && Array.from(value).every(Number.isFinite);
}

function cloneJSON(value) {
  return JSON.parse(canonical(value));
}

function normalizeAssemblies(assemblies, representationIds) {
  requireValid(Array.isArray(assemblies) && assemblies.length <= MAX_REPRESENTATIONS, 'Invalid assembly count');
  const assemblyIds = new Set();
  const assemblyKeys = new Set(['id', 'name', 'units', 'instances', 'constraints', 'evidence']);
  const instanceKeys = new Set(['id', 'representationId', 'translationM', 'rotationQuaternion', 'scale', 'role', 'evidence']);
  return assemblies.map(assembly => {
    requireValid(isRecord(assembly) && Object.keys(assembly).every(key => assemblyKeys.has(key)) &&
      validLabel(assembly.id) && !assemblyIds.has(assembly.id) && assembly.units === 'm' &&
      (assembly.name === undefined || validLabel(assembly.name)) && Array.isArray(assembly.instances) &&
      assembly.instances.length > 0 && assembly.instances.length <= MAX_CHUNKS, 'Invalid or duplicate assembly identity, units, or instances');
    assemblyIds.add(assembly.id);
    const instanceIds = new Set();
    const instances = assembly.instances.map(instance => {
      requireValid(isRecord(instance) && Object.keys(instance).every(key => instanceKeys.has(key)) &&
        validLabel(instance.id) && !instanceIds.has(instance.id) && validLabel(instance.representationId) &&
        representationIds.has(instance.representationId), 'Invalid or duplicate assembly instance or representation reference');
      instanceIds.add(instance.id);
      requireValid(finiteVector(instance.translationM, 3), 'Invalid assembly translation in meters');
      const rotation = instance.rotationQuaternion === undefined ? [0, 0, 0, 1] : instance.rotationQuaternion;
      const scale = instance.scale === undefined ? [1, 1, 1] : instance.scale;
      requireValid(finiteVector(rotation, 4) && Math.abs(Math.hypot(...rotation) - 1) <= 1e-6,
        'Invalid normalized assembly rotation quaternion');
      requireValid(finiteVector(scale, 3) && scale.every(value => value > 0), 'Invalid positive assembly scale');
      requireValid(instance.role === undefined || validLabel(instance.role), 'Invalid assembly instance role');
      return cloneJSON({ ...instance, rotationQuaternion: rotation, scale });
    });
    const constraints = assembly.constraints === undefined ? [] : assembly.constraints;
    requireValid(Array.isArray(constraints) && constraints.length <= MAX_CHUNKS, 'Invalid assembly constraints');
    for (const constraint of constraints) {
      requireValid(isRecord(constraint) && constraint.status === 'unverified' && Object.hasOwn(constraint, 'evidence') &&
        ((validLabel(constraint.evidence) && constraint.evidence.trim().length > 0) ||
          (isRecord(constraint.evidence) && Object.keys(constraint.evidence).length > 0)),
        'Assembly constraints require explicit evidence and unverified status');
    }
    return cloneJSON({ ...assembly, instances, constraints });
  });
}

function createPrototype(directory, input, { compress = true, codec: compressionCodec = 'gzip', chunking = 'view-v1' } = {}) {
  requireValid(CHUNKING.has(chunking), 'Unsupported chunking profile');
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
    requireValid(rep.hold === undefined || validHold(rep.hold), 'Invalid representation hold');
    requireValid(rep.evidence === undefined || isRecord(rep.evidence), 'Invalid representation evidence');
    const chunks = decompose(rep.format, rep.bytes, chunking).map(({ kind, bytes }) => {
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
  if (input.assemblies !== undefined) manifest.assemblies = normalizeAssemblies(input.assemblies, ids);
  // An absent profile denotes the original view-v1 layout.
  if (chunking !== 'view-v1') manifest.chunking = chunking;
  manifest.contentRevision = prototypeContentRevision(manifest);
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
  requireValid(manifest.chunking === undefined || CHUNKING.has(manifest.chunking), 'Unsupported chunking profile');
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
  const kinds = new Set(['header', 'chunk-header', 'json', 'bufferView', 'gap', 'opaque-chunk', 'opaque', 'archive-metadata', 'archive-payload']);
  for (const rep of manifest.representations) {
    requireValid(isRecord(rep) && validLabel(rep.id) && !ids.has(rep.id) && validLabel(rep.role) &&
      (validLabel(rep.state) || isRecord(rep.state)) && validHold(rep.hold) && FORMATS.has(rep.format) &&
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
  if (manifest.assemblies !== undefined) {
    const assemblies = normalizeAssemblies(manifest.assemblies, ids);
    requireValid(canonical(assemblies) === canonical(manifest.assemblies), 'Invalid canonical assembly metadata');
  }
  requireValid(manifest.contentRevision === undefined || (validHash(manifest.contentRevision) &&
    manifest.contentRevision === prototypeContentRevision(manifest)), 'Prototype content revision mismatch');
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

function readVerifiedBlob(directory, hash, blob) {
  const encoded = readRegularFile(blobPath(directory, hash), MAX_BYTES, blob.encodedBytes);
  requireValid(sha256(encoded) === blob.encodedSha256, 'Encoded blob hash mismatch');
  const options = { maxOutputLength: blob.rawBytes };
  const raw = blob.codec === 'gzip' ? zlib.gunzipSync(encoded, options) :
    blob.codec === 'brotli' ? zlib.brotliDecompressSync(encoded, options) : encoded;
  requireValid(raw.length === blob.rawBytes && sha256(raw) === hash, 'Raw blob hash or length mismatch');
  return { encoded, raw };
}

function restoreVerifiedRepresentation(manifest, rep, readRaw) {
  const restored = Buffer.alloc(rep.rawBytes);
  let offset = 0;
  for (const { hash } of rep.chunks) {
    const raw = readRaw(hash);
    requireValid(raw.length <= restored.length - offset, 'Restored representation length exceeds declaration');
    raw.copy(restored, offset);
    offset += raw.length;
  }
  requireValid(offset === restored.length && sha256(restored) === rep.sha256, 'Restored representation hash mismatch');
  // Verify the declared chunk boundaries and kinds against the restored standard file.
  const expected = decompose(rep.format, restored, manifest.chunking ?? 'view-v1').map(({ kind, bytes }) => ({ kind, hash: sha256(bytes) }));
  requireValid(canonical(expected) === canonical(rep.chunks), 'Restored representation chunk layout mismatch');
  return restored;
}

function restoreRepresentation(directory, id) {
  const manifest = loadPrototype(directory);
  const rep = manifest.representations.find(item => item.id === id);
  requireValid(rep, 'Unknown representation ID');
  return restoreVerifiedRepresentation(manifest, rep, hash => readVerifiedBlob(directory, hash, manifest.blobs[hash]).raw);
}

function freezeJSON(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freezeJSON);
    Object.freeze(value);
  }
  return value;
}

function directoryIdentity(directory) {
  const { dev, ino } = ensureDirectory(directory);
  return { directory, dev, ino };
}

function checkDirectoryIdentity(identity) {
  const { dev, ino } = ensureDirectory(identity.directory);
  requireValid(dev === identity.dev && ino === identity.ino, 'Prototype snapshot directory changed');
}

/** One content-addressed open. Retain only verified blobs needed by another
 * pending chunk occurrence, and release them after their last planned use.
 * Optional work/output budgets restrict callers such as the semantic editor;
 * generic archives retain their existing per-representation size limits. */
function openPrototypeSnapshot(directory, { cacheLimitBytes = DEFAULT_VERIFIED_CACHE_BYTES,
  maxRestoredBytes = Number.MAX_SAFE_INTEGER, maxDecodedBytes = Number.MAX_SAFE_INTEGER } = {}) {
  requireValid(boundedInteger(cacheLimitBytes) && boundedInteger(maxRestoredBytes, Number.MAX_SAFE_INTEGER) &&
    boundedInteger(maxDecodedBytes, Number.MAX_SAFE_INTEGER), 'Invalid prototype snapshot budget');
  directory = path.resolve(directory);
  const archiveIdentity = directoryIdentity(directory);
  const blobsIdentity = directoryIdentity(path.join(directory, 'blobs'));
  const manifest = freezeJSON(loadPrototype(directory));
  checkDirectoryIdentity(archiveIdentity);
  checkDirectoryIdentity(blobsIdentity);
  const representations = new Map(manifest.representations.map(rep => [rep.id, rep]));
  const pendingRepresentations = new Set(representations.keys());
  const remainingUses = new Map();
  for (const rep of manifest.representations) {
    for (const { hash } of rep.chunks) remainingUses.set(hash, (remainingUses.get(hash) ?? 0) + 1);
  }
  const cache = new Map();
  const stats = { blobReads: 0, cacheHits: 0, cacheEvictions: 0, lastUseEvictions: 0,
    cachedBytes: 0, peakCachedBytes: 0, decodedBytes: 0, restoredBytes: 0 };
  let status = 'open';

  function evict(hash) {
    stats.cachedBytes -= cache.get(hash).buffer.byteLength;
    cache.delete(hash);
  }

  function readRaw(hash, consumePlan) {
    let remaining = remainingUses.get(hash) ?? 0;
    // Each distinct representation is planned once. Repeated caller requests
    // remain exact, but do not consume the future uses of other representations.
    if (consumePlan) {
      remaining--;
      if (remaining === 0) remainingUses.delete(hash);
      else remainingUses.set(hash, remaining);
    }
    const cached = cache.get(hash);
    if (cached !== undefined) {
      stats.cacheHits++;
      if (remaining === 0) {
        evict(hash);
        stats.lastUseEvictions++;
      } else {
        cache.delete(hash);
        cache.set(hash, cached);
      }
      return cached;
    }
    const blob = manifest.blobs[hash];
    requireValid(blob.rawBytes <= maxDecodedBytes - stats.decodedBytes, 'Prototype snapshot decoded-byte budget exceeded');
    stats.decodedBytes += blob.rawBytes;
    checkDirectoryIdentity(archiveIdentity);
    checkDirectoryIdentity(blobsIdentity);
    stats.blobReads++;
    const { raw } = readVerifiedBlob(directory, hash, blob);
    if (remaining > 0 && raw.length <= cacheLimitBytes) {
      while (raw.length > cacheLimitBytes - stats.cachedBytes) {
        evict(cache.keys().next().value);
        stats.cacheEvictions++;
      }
      // Native decompression can return a short view into a much larger
      // backing allocation. Retain only a private, exact-sized backing buffer
      // so the cache limit and counters describe the actual retained bytes.
      let retained = raw;
      if (raw.byteOffset !== 0 || raw.buffer.byteLength !== raw.length) {
        retained = Buffer.alloc(raw.length);
        raw.copy(retained);
      }
      cache.set(hash, retained);
      stats.cachedBytes += retained.buffer.byteLength;
      stats.peakCachedBytes = Math.max(stats.peakCachedBytes, stats.cachedBytes);
    }
    return raw;
  }

  function release() {
    cache.clear();
    remainingUses.clear();
    pendingRepresentations.clear();
    stats.cachedBytes = 0;
  }

  function restore(id) {
    requireValid(status === 'open', 'Prototype snapshot is closed or revoked');
    try {
      const rep = representations.get(id);
      requireValid(rep, 'Unknown representation ID');
      requireValid(rep.rawBytes <= maxRestoredBytes - stats.restoredBytes, 'Prototype snapshot restored-byte budget exceeded');
      stats.restoredBytes += rep.rawBytes;
      const consumePlan = pendingRepresentations.delete(id);
      return restoreVerifiedRepresentation(manifest, rep, hash => readRaw(hash, consumePlan));
    } catch (error) {
      status = 'revoked';
      release();
      throw error;
    }
  }

  return Object.freeze({ manifest, representation: id => representations.get(id), restore,
    stats: () => ({ ...stats, status }), close() {
      if (status === 'open') status = 'closed';
      release();
    } });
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
  const profiles = {web:'glb',android:'glb',windows:'glb',macos:'glb','ios-ar':'usdz','apple-native':'reality',cutout:'png'};
  requireValid(isRecord(request) && (validLabel(request.state) || isRecord(request.state)), 'An exact state is required');
  if (request.target!==undefined) requireValid(Object.hasOwn(profiles,request.target) && (request.format===undefined || request.format===profiles[request.target]), 'Conflicting or unsupported target profile');
  const format=request.format ?? profiles[request.target];
  requireValid(FORMATS.has(format), 'Unsupported target or format');
  const matches=manifest.representations.filter(rep=>canonical(rep.state)===canonical(request.state) &&
    rep.format===format && (request.role===undefined || rep.role===request.role));
  requireValid(matches.length===1, matches.length ? 'Ambiguous representation' : 'Requested representation is unavailable');
  return {...matches[0], status:'research-preview'};
}

function selectAssembly(directory, id) {
  const manifest = loadPrototype(directory);
  const assembly = manifest.assemblies?.find(item => item.id === id);
  requireValid(assembly, 'Unknown assembly ID');
  const representations = new Map(manifest.representations.map(rep => [rep.id, rep]));
  const instances = assembly.instances.map(instance => ({ ...instance,
    representation: { ...representations.get(instance.representationId), status: 'research-preview' } }));
  return cloneJSON({ ...assembly, instances, status: 'research-preview' });
}

// Resolve already-existing ancestors before comparing output and source. This rejects an
// output within the source even if the caller names it through a symlinked parent directory.
function prospectiveRealPath(directory) {
  let current = path.resolve(directory);
  const suffix = [];
  while (!fs.existsSync(current)) {
    suffix.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(fs.realpathSync(current), ...suffix);
}

function reviseAssembly(directory, assemblyId, request, destination) {
  const source = loadPrototype(directory);
  const assembly = source.assemblies?.find(item => item.id === assemblyId);
  requireValid(assembly, 'Unknown assembly ID');
  requireValid(isRecord(request) && Object.keys(request).every(key => key === 'edits') &&
    Array.isArray(request.edits) && request.edits.length > 0 && request.edits.length <= MAX_CHUNKS,
    'Invalid assembly revision edits');
  const instanceIds = new Set(assembly.instances.map(instance => instance.id));
  const changes = new Map();
  const transformKeys = ['translationM', 'rotationQuaternion', 'scale'];
  const editKeys = new Set(['instanceId', 'remove', ...transformKeys]);
  const editedInstanceIds = [];
  const removedInstanceIds = [];
  for (const edit of request.edits) {
    requireValid(isRecord(edit) && Object.keys(edit).every(key => editKeys.has(key)) &&
      validLabel(edit.instanceId) && instanceIds.has(edit.instanceId) && !changes.has(edit.instanceId),
      'Invalid, unknown or duplicate assembly instance edit');
    const updates = Object.fromEntries(transformKeys.filter(key => Object.hasOwn(edit, key)).map(key => [key, edit[key]]));
    const hasTransforms = Object.keys(updates).length > 0;
    if (Object.hasOwn(edit, 'remove')) {
      requireValid(edit.remove === true && !hasTransforms, 'Conflicting or invalid assembly removal edit');
      changes.set(edit.instanceId, { remove: true });
      removedInstanceIds.push(edit.instanceId);
    } else {
      requireValid(hasTransforms && Object.values(updates).every(value => value !== undefined), 'Assembly edit needs explicit transforms');
      changes.set(edit.instanceId, updates);
      editedInstanceIds.push(edit.instanceId);
    }
  }
  const instances = assembly.instances.filter(instance => !changes.get(instance.id)?.remove)
    .map(instance => ({ ...instance, ...changes.get(instance.id) }));
  const revisedAssemblies = source.assemblies.map(item => item.id === assemblyId ? { ...item, instances } : item);
  const representationIds = new Set(source.representations.map(rep => rep.id));
  const manifest = { ...source, assemblies: normalizeAssemblies(revisedAssemblies, representationIds) };
  manifest.contentRevision = prototypeContentRevision(manifest);
  manifest.revision = prototypeRevision(manifest);
  validateManifest(manifest);
  const encodedManifest = Buffer.from(canonical(manifest) + '\n');
  requireValid(encodedManifest.length <= MAX_MANIFEST, 'Revised manifest is too large');

  requireValid(validLabel(destination), 'Invalid assembly revision destination');
  const sourcePath = fs.realpathSync(directory);
  const destinationPath = prospectiveRealPath(destination);
  const relative = path.relative(sourcePath, destinationPath);
  requireValid(relative !== '' && (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)),
    'Assembly revision destination must be outside the source package');
  if (!fs.existsSync(destination)) fs.mkdirSync(destination, { recursive: true });
  ensureDirectory(destination);
  requireValid(fs.readdirSync(destination).length === 0, 'Assembly revision destination must be empty');
  fs.mkdirSync(path.join(destination, 'blobs'));
  let reusedEncodedBytes = 0;
  let reusedRawBytes = 0;
  for (const [hash, blob] of Object.entries(manifest.blobs)) {
    const { encoded } = readVerifiedBlob(directory, hash, blob);
    // Copy verified bytes so editing a later package cannot alter the prior package's inode.
    fs.writeFileSync(blobPath(destination, hash), encoded, { flag: 'wx' });
    reusedEncodedBytes += blob.encodedBytes;
    reusedRawBytes += blob.rawBytes;
  }
  // Publish the manifest only after all source blobs have been verified and copied.
  fs.writeFileSync(path.join(destination, 'manifest.json'), encodedManifest, { flag: 'wx' });
  return { manifest, receipt: {
    sourceRevision: source.revision,
    revision: manifest.revision,
    sourceContentRevision: source.contentRevision ?? prototypeContentRevision(source),
    contentRevision: manifest.contentRevision,
    reusedBlobs: Object.keys(manifest.blobs).length,
    reusedEncodedBytes,
    reusedRawBytes,
    newBlobBytes: 0,
    copiedBlobBytes: reusedEncodedBytes,
    manifestSha256: sha256(encodedManifest),
    manifestBytes: encodedManifest.length,
    editedInstanceIds,
    removedInstanceIds,
  } };
}

module.exports = { createPrototype, choosePackingProfile, validateArchiveGlb, loadPrototype, openPrototypeSnapshot, restoreRepresentation, prototypeStats, selectRepresentation, selectAssembly, reviseAssembly };
