const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const jsonBytes = value => Buffer.from(JSON.stringify(value));
const gzipBytes = bytes => gzipSync(bytes, { level: 6, mtime: 0 }).length;
const wireBytes = bytes => Math.min(bytes.length, gzipBytes(bytes));

function parseGlb(bytes) {
  if (bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length) {
    throw new Error('Expected a valid glTF 2.0 binary container');
  }
  let document, bin;
  for (let offset = 12; offset < bytes.length;) {
    const length = bytes.readUInt32LE(offset);
    const type = bytes.readUInt32LE(offset + 4);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (data.length !== length) throw new Error('Truncated GLB chunk');
    if (type === 0x4e4f534a) document = JSON.parse(data);
    if (type === 0x004e4942) bin = data;
    offset += 8 + length;
  }
  if (!document) throw new Error('GLB is missing its JSON chunk');
  return { document, bin: bin || Buffer.alloc(0) };
}

// A standard glTF collection: each bufferView gets a content-addressed external
// buffer, including embedded textures and extension-compressed payloads. Duplicate
// bytes share a single resource, and accessor/texture/mesh references remain intact.
function splitExternal(bytes, directory, name) {
  const { document, bin } = parseGlb(bytes);
  if (document.extensionsUsed?.includes('KHR_meshopt_compression')) throw new Error('KHR_meshopt_compression ranges require explicit remapping');
  const sourceBuffers = document.buffers || [];
  const views = document.bufferViews || [];
  const buffers = [];
  const byDigest = new Map();
  const resources = new Map();
  fs.mkdirSync(path.join(directory, 'resources'), { recursive: true });
  function externalize(range) {
    const src = sourceBuffers[range.buffer];
    const offset = range.byteOffset || 0;
    if (!src) throw new Error('Unknown source buffer');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(range.byteLength) || range.byteLength <= 0 || offset + range.byteLength > src.byteLength) throw new Error('Invalid external buffer range');
    if (src.uri || range.buffer !== 0 || offset + range.byteLength > bin.length) {
      // EXT_meshopt_compression permits an unpopulated fallback buffer when
      // the compressed data is required. Preserve that standard declaration.
      if (src.extensions?.EXT_meshopt_compression?.fallback === true && !src.uri) {
        range.buffer = buffers.length;
        buffers.push(src);
        return;
      }
      throw new Error('External or unavailable GLB source buffer');
    }
    const payload = bin.subarray(offset, offset + range.byteLength);
    const digest = hash(payload);
    let index = byDigest.get(digest);
    if (index === undefined) {
      index = buffers.length;
      byDigest.set(digest, index);
      const uri = `resources/${digest}.bin`;
      buffers.push({ byteLength: payload.length, uri });
      const filename = path.join(directory, uri);
      if (!fs.existsSync(filename)) fs.writeFileSync(filename, payload);
      else if (hash(fs.readFileSync(filename)) !== digest) throw new Error(`Content-addressed resource collision: ${filename}`);
      resources.set(digest, { bytes: payload.length, gzipBytes: gzipBytes(payload), wireBytes: wireBytes(payload) });
    }
    range.buffer = index;
    // The accessor's relative offset and stride remain unchanged.
    delete range.byteOffset;
  }
  for (const view of views) {
    externalize(view);
    const compressed = view.extensions?.EXT_meshopt_compression;
    if (compressed) externalize(compressed);
  }
  if (document.images?.some(image => image.uri && !image.uri.startsWith('data:'))) {
    throw new Error('External images in source GLB require an explicit resource corpus');
  }
  if (buffers.length) document.buffers = buffers;
  else delete document.buffers;
  const json = jsonBytes(document);
  const target = path.join(directory, `${name}.gltf`);
  fs.writeFileSync(target, json);
  return { target, metadataBytes: json.length, metadataGzipBytes: gzipBytes(json), metadataWireBytes: wireBytes(json), resources };
}

module.exports = { hash, gzipBytes, wireBytes, jsonBytes, parseGlb, splitExternal };
