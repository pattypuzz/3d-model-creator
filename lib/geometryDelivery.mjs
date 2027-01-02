/** Research-only standard GLB delivery. Original bytes remain the authoritative fallback. */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptEncoder, MeshoptDecoder } from 'meshoptimizer';
import { MeshoptDecoder as PreviewDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const require = createRequire(import.meta.url);
const MESHOPT = 'EXT_meshopt_compression';
const WEBP = 'EXT_texture_webp';
const PROFILES = new Set(['meshopt-exact', 'webp-lossless', 'webp-quality', 'meshopt-cache']);
const KNOWN_EXTENSIONS = new Set(ALL_EXTENSIONS.map(extension => extension.EXTENSION_NAME));
const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const ELEMENT_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
// Match the decoded geometry budget enforced by the Morphiv source reader.
const MAX_MESHOPT_DECODED_BYTES = 512 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const align = length => Math.ceil(length / 4) * 4;

function parseGLB(bytes) {
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length) throw new Error('Expected a complete GLB version 2');
  const jsonLength = bytes.readUInt32LE(12);
  if (bytes.readUInt32LE(16) !== 0x4e4f534a || jsonLength % 4 || 20 + jsonLength > bytes.length) throw new Error('Invalid GLB JSON chunk');
  const json = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength));
  const offset = 20 + jsonLength;
  if (offset + 8 > bytes.length || bytes.readUInt32LE(offset + 4) !== 0x004e4942 ||
      offset + 8 + bytes.readUInt32LE(offset) !== bytes.length) throw new Error('Unsupported GLB chunks');
  const binary = bytes.subarray(offset + 8);
  if (!json.buffers?.length || json.buffers[0].uri !== undefined || json.buffers[0].byteLength > binary.length ||
      binary.length - json.buffers[0].byteLength > 3 || json.buffers.slice(1).some(buffer =>
        buffer.uri !== undefined || !buffer.extensions?.[MESHOPT]?.fallback)) throw new Error('External or unsupported GLB buffers');
  return { json, binary };
}

function writeGLB(json, binary) {
  const jsonData = Buffer.from(JSON.stringify(json));
  const jsonSize = align(jsonData.length);
  const binarySize = align(binary.length);
  const output = Buffer.alloc(28 + jsonSize + binarySize);
  output.writeUInt32LE(0x46546c67, 0);
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(jsonSize, 12);
  output.writeUInt32LE(0x4e4f534a, 16);
  output.fill(0x20, 20, 20 + jsonSize);
  jsonData.copy(output, 20);
  output.writeUInt32LE(binarySize, 20 + jsonSize);
  output.writeUInt32LE(0x004e4942, 24 + jsonSize);
  binary.copy(output, 28 + jsonSize);
  return output;
}

function requireExtension(json, name) {
  for (const field of ['extensionsUsed', 'extensionsRequired']) {
    json[field] ??= [];
    if (!json[field].includes(name)) json[field].push(name);
  }
}

// Every physical range is retained or explicitly changed, including unclaimed bytes and padding.
// Reject overlapping ranges as a conservative fallback because their consumers may differ.
function physicalRanges(json, binary) {
  const ranges = [];
  function append(def, index, compressed) {
    if (def.buffer !== 0) return;
    const start = def.byteOffset ?? 0;
    const end = start + def.byteLength;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > json.buffers[0].byteLength || end <= start) {
      throw new Error('Invalid physical bufferView range');
    }
    ranges.push({ def, index, compressed, start, end, data: binary.subarray(start, end) });
  }
  for (const [index, view] of (json.bufferViews ?? []).entries()) {
    append(view, index, false);
    if (view.extensions?.[MESHOPT]) append(view.extensions[MESHOPT], index, true);
    if (view.buffer !== 0 && (!view.extensions?.[MESHOPT] || !json.buffers[view.buffer]?.extensions?.[MESHOPT]?.fallback)) {
      throw new Error('Unsupported virtual bufferView');
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let index = 1; index < ranges.length; index++) {
    if (ranges[index - 1].end > ranges[index].start) throw new Error('Overlapping physical bufferViews');
  }
  return ranges;
}

function accessorViews(json) {
  const uses = new Map();
  for (const accessor of json.accessors ?? []) {
    if (accessor.bufferView !== undefined) {
      if (!uses.has(accessor.bufferView)) uses.set(accessor.bufferView, []);
      uses.get(accessor.bufferView).push(accessor);
    }
  }
  return uses;
}

function geometryShape(view, accessors, length) {
  if (!accessors?.length || length < 64 || accessors.some(accessor => accessor.sparse || accessor.extensions)) return null;
  if (view.target === 34963) {
    const strides = new Set(accessors.map(accessor => COMPONENT_BYTES[accessor.componentType]));
    const stride = [...strides][0];
    if (strides.size !== 1 || ![2, 4].includes(stride) || accessors.some(accessor => accessor.type !== 'SCALAR') || length % stride) return null;
    return { mode: 'INDICES', byteStride: stride, count: length / stride };
  }
  // For tightly packed accessors prefer their natural stride. More heterogeneous views are
  // still valid byte-exact attribute streams using a 4-byte record, provided no explicit stride differs.
  const strides = new Set(accessors.map(accessor => COMPONENT_BYTES[accessor.componentType] * ELEMENT_COMPONENTS[accessor.type]));
  const natural = strides.size === 1 ? [...strides][0] : 4;
  const stride = view.byteStride ?? (natural % 4 === 0 && length % natural === 0 ? natural : 4);
  if (!stride || stride % 4 || stride > 256 || length % stride) return null;
  return { mode: 'ATTRIBUTES', byteStride: stride, count: length / stride };
}

function encodeExact(data, shape) {
  const { count, byteStride, mode } = shape;
  // Version zero is supported by the Three.js 0.160 preview's bundled Meshopt decoder.
  const encoded = Buffer.from(MeshoptEncoder.encodeGltfBuffer(data, count, byteStride, mode, 0));
  for (const decoder of [MeshoptDecoder, PreviewDecoder]) {
    const decoded = Buffer.alloc(data.length);
    decoder.decodeGltfBuffer(decoded, count, byteStride, encoded, mode, 'NONE');
    if (!decoded.equals(data)) throw new Error(`Meshopt ${mode} did not round-trip byte-exactly`);
  }
  return encoded;
}

// Restrict the cache/weld experiment to static, extension-free triangle primitives whose
// complete accessor/view ownership can be proven. Control node and material IDs stay unchanged.
function optimizeStaticTriangles(json, ranges) {
  const results = [];
  if ((json.extensionsUsed ?? []).some(name => !/^(EXT_meshopt_compression|EXT_texture_webp|KHR_texture_.*|KHR_materials_.*|KHR_mesh_quantization|KHR_lights_punctual)$/.test(name))) return results;
  const physical = new Map(ranges.filter(range => !range.compressed).map(range => [range.index, range]));
  const uses = new Map();
  const protectedMeshes = new Set();
  const nodes = json.nodes ?? [];
  function protectNode(id) {
    const node = nodes[id];
    if (!node) return;
    if (node.mesh !== undefined) protectedMeshes.add(node.mesh);
    for (const child of node.children ?? []) protectNode(child);
  }
  for (const node of nodes) if (node.skin !== undefined || node.weights || node.extensions) {
    if (node.mesh !== undefined) protectedMeshes.add(node.mesh);
  }
  function use(id) { if (id !== undefined) uses.set(id, (uses.get(id) ?? 0) + 1); }
  for (const skin of json.skins ?? []) use(skin.inverseBindMatrices);
  for (const animation of json.animations ?? []) {
    for (const sampler of animation.samplers ?? []) { use(sampler.input); use(sampler.output); }
    for (const channel of animation.channels ?? []) protectNode(channel.target?.node);
  }
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) {
    use(primitive.indices);
    for (const id of Object.values(primitive.attributes)) use(id);
    for (const target of primitive.targets ?? []) for (const id of Object.values(target)) use(id);
  }
  const viewUses = accessorViews(json);
  const imageViews = new Set((json.images ?? []).map(image => image.bufferView));
  const validAccessor = accessor => accessor && !accessor.sparse && !accessor.extensions && !accessor.extras &&
    physical.has(accessor.bufferView) && !json.bufferViews[accessor.bufferView].extensions && !imageViews.has(accessor.bufferView);
  for (const [meshId, mesh] of (json.meshes ?? []).entries()) {
    if (protectedMeshes.has(meshId) || mesh.extras || mesh.extensions || mesh.weights) continue;
    for (const [primitiveId, primitive] of mesh.primitives.entries()) {
      const material = json.materials?.[primitive.material];
      if ((primitive.mode ?? 4) !== 4 || primitive.extras || primitive.extensions || primitive.targets ||
          material?.alphaMode === 'BLEND' || material?.extensions?.KHR_materials_transmission || material?.extensions?.KHR_materials_diffuse_transmission) continue;
      const entries = Object.entries(primitive.attributes);
      if (!entries.length || entries.some(([semantic]) => !/^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+|COLOR_\d+)$/.test(semantic))) continue;
      const indices = json.accessors[primitive.indices];
      const attrs = entries.map(([, id]) => json.accessors[id]);
      const vertexCount = attrs[0]?.count;
      if (!validAccessor(indices) || indices.type !== 'SCALAR' || ![5121, 5123, 5125].includes(indices.componentType) || indices.count % 3 ||
          indices.byteOffset || viewUses.get(indices.bufferView)?.length !== 1 || uses.get(primitive.indices) !== 1 || !vertexCount ||
          entries.some(([, id], i) => uses.get(id) !== 1 || !validAccessor(attrs[i]) || attrs[i].count !== vertexCount || !ELEMENT_COMPONENTS[attrs[i].type] || !COMPONENT_BYTES[attrs[i].componentType])) continue;
      const attrSet = new Set(attrs);
      if (attrs.some(accessor => !viewUses.get(accessor.bufferView).every(other => attrSet.has(other)))) continue;
      const indexRange = physical.get(indices.bufferView);
      const indexStride = COMPONENT_BYTES[indices.componentType];
      if (indexRange.data.length !== indices.count * indexStride) continue;
      const layouts = attrs.map(accessor => {
        const range = physical.get(accessor.bufferView);
        const width = COMPONENT_BYTES[accessor.componentType] * ELEMENT_COMPONENTS[accessor.type];
        return { accessor, range, width, offset: accessor.byteOffset ?? 0, stride: range.def.byteStride ?? width };
      });
      if (layouts.some(({ range, width, offset, stride }) => stride < width || (range.def.byteStride && offset + width > stride) || offset + (vertexCount - 1) * stride + width > range.data.length)) continue;
      const original = Uint32Array.from({ length: indices.count }, (_, i) => indexRange.data.readUIntLE(i * indexStride, indexStride));
      if (original.some(index => index >= vertexCount) || new Set(original).size !== vertexCount) continue;
      // Full raw tuple identity includes signed zero, normalized integers, UV seams, and colors.
      const representatives = [], uniqueByKey = new Map(), oldToUnique = new Uint32Array(vertexCount);
      for (let vertex = 0; vertex < vertexCount; vertex++) {
        const key = layouts.map(({ range, width, offset, stride }) => {
          const begin = offset + vertex * stride;
          return range.data.toString('hex', begin, begin + width);
        }).join('/');
        if (!uniqueByKey.has(key)) { uniqueByKey.set(key, representatives.length); representatives.push(vertex); }
        oldToUnique[vertex] = uniqueByKey.get(key);
      }
      const remapped = Uint32Array.from(original, vertex => oldToUnique[vertex]);
      const [remap, count] = MeshoptEncoder.reorderMesh(remapped, true, false);
      if (count !== representatives.length || remap.length !== count || new Set(remap).size !== count) throw new Error('Invalid cache remap');
      const finalRepresentatives = new Uint32Array(count);
      for (let i = 0; i < count; i++) finalRepresentatives[remap[i]] = representatives[i];
      // Validate the oriented triangle multiset, with duplicates, using exact full-tuple IDs.
      // Each ID was assigned by the complete raw byte tuple above.
      function triangles(array, getKey) {
        const result = [];
        for (let i = 0; i < array.length; i += 3) result.push([getKey(array[i]), getKey(array[i + 1]), getKey(array[i + 2])].join('|'));
        return result.sort();
      }
      const oldTriangles = triangles(original, vertex => oldToUnique[vertex]);
      const newTriangles = triangles(remapped, vertex => oldToUnique[finalRepresentatives[vertex]]);
      if (oldTriangles.some((value, i) => value !== newTriangles[i])) throw new Error('Full vertex triangle tuples changed during cache optimization');
      const indexWidth = count <= 65535 ? 2 : 4;
      const indexBytes = Buffer.alloc(remapped.length * indexWidth);
      for (let i = 0; i < remapped.length; i++) indexBytes.writeUIntLE(remapped[i], i * indexWidth, indexWidth);
      indices.componentType = indexWidth === 2 ? 5123 : 5125;
      if (indices.min) indices.min = [0];
      if (indices.max) indices.max = [count - 1];
      indexRange.data = indexBytes;
      indexRange.def.byteLength = indexBytes.length;
      for (const viewId of new Set(attrs.map(accessor => accessor.bufferView))) {
        const group = layouts.filter(layout => layout.accessor.bufferView === viewId);
        const range = group[0].range;
        let byteLength = 0;
        const outputLayouts = group.map(layout => {
          if (range.def.byteStride) return { offset: layout.offset, stride: layout.stride };
          const offset = align(byteLength);
          byteLength = offset + count * layout.width;
          return { offset, stride: layout.width };
        });
        if (range.def.byteStride) byteLength = count * range.def.byteStride;
        const output = Buffer.alloc(byteLength);
        for (const [i, layout] of group.entries()) {
          const target = outputLayouts[i];
          for (let vertex = 0; vertex < count; vertex++) {
            const begin = layout.offset + finalRepresentatives[vertex] * layout.stride;
            const end = begin + layout.width;
            layout.range.data.copy(output, target.offset + vertex * target.stride, begin, end);
          }
          layout.accessor.count = count;
          layout.accessor.byteOffset = target.offset;
        }
        range.data = output;
        range.def.byteLength = output.length;
      }
      results.push({ mesh: meshId, primitive: primitiveId, sourceVertices: vertexCount, candidateVertices: count,
        sourceIndexBytes: indexStride, candidateIndexBytes: indexWidth, triangles: indices.count / 3, exactExpandedTuples: true });
    }
  }
  return results;
}

function addVirtualRange(json, length) {
  let index = json.buffers.findIndex(buffer => buffer.extensions?.[MESHOPT]?.fallback);
  if (index < 0) {
    index = json.buffers.length;
    json.buffers.push({ byteLength: 0, extensions: { [MESHOPT]: { fallback: true } } });
  }
  const buffer = json.buffers[index];
  const offset = align(buffer.byteLength);
  buffer.byteLength = offset + length;
  return { buffer: index, byteOffset: offset };
}

export function pngColorSafe(bytes, {allowSRGB = true} = {}) {
  if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return false;
  if (bytes[24] !== 8 || ![2, 6].includes(bytes[25])) return false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset + length + 12 > bytes.length) return false;
    if (['iCCP', 'gAMA', 'cHRM', 'cICP', 'sBIT', 'acTL', 'tRNS', 'eXIf'].includes(type)) return false;
    if (!allowSRGB && type === 'sRGB') return false;
    if (type === 'IEND') return true;
    offset += length + 12;
  }
  return false;
}

function textureRoles(json) {
  const roles = new Map();
  function walk(value, key = '') {
    if (!value || typeof value !== 'object') return;
    if (/texture$/i.test(key) && Number.isInteger(value.index)) {
      if (!roles.has(value.index)) roles.set(value.index, new Set());
      roles.get(value.index).add(key);
    }
    for (const [childKey, child] of Object.entries(value)) walk(child, childKey);
  }
  for (const material of json.materials ?? []) walk(material);
  return roles;
}

async function decodedImage(sharp, bytes) {
  const { data, info } = await sharp(bytes, { failOn: 'error' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error('Expected exact RGBA decode');
  return { data, width: info.width, height: info.height };
}

async function encodeWebp(data, mimeType, profile, quality) {
  const lossless = profile === 'webp-lossless';
  if (mimeType === 'image/png' && !pngColorSafe(data)) return { reason: 'PNG color metadata, precision, or transparency format not certified' };
  if (mimeType !== 'image/png' && (lossless || mimeType !== 'image/jpeg')) return { reason: 'Unsupported input format' };
  let sharp;
  try { sharp = require('sharp'); }
  catch { return { reason: 'Local sharp decoder unavailable' }; }
  const metadata = await sharp(data).metadata();
  if (metadata.icc || metadata.hasProfile || (metadata.orientation && metadata.orientation !== 1) || metadata.space !== 'srgb') {
    return { reason: 'Color space or orientation not certified' };
  }
  const folder = mkdtempSync(join(tmpdir(), 'geometry-delivery-'));
  const input = join(folder, mimeType === 'image/png' ? 'source.png' : 'source.jpg');
  let result;
  try {
    writeFileSync(input, data);
    const args = ['-quiet', '-exact', '-alpha_q', '100', ...(lossless ? ['-lossless', '-z', '9'] : ['-q', String(quality), '-m', '6']), input, '-o', '-'];
    const encoder = require('./localRuntimes').cwebpExecutable();
    if (!encoder) return { reason: 'Install cwebp and refresh local engines in Settings to enable WebP conversion' };
    result = spawnSync(encoder, args, { maxBuffer: Math.max(data.length * 4, 16 * 1024 * 1024), timeout: 60_000 });
  } finally {
    unlinkSync(input);
    rmdirSync(folder);
  }
  if (result.status !== 0 || !result.stdout?.length) return { reason: result.error?.message ?? 'Local cwebp unavailable or conversion failed' };
  const encoded = result.stdout;
  const before = await decodedImage(sharp, data);
  const after = await decodedImage(sharp, encoded);
  if (before.width !== after.width || before.height !== after.height) return { reason: 'Decoded dimensions differ' };
  for (let offset = 3; offset < before.data.length; offset += 4) {
    if (before.data[offset] !== after.data[offset]) return { reason: 'Decoded alpha differs' };
  }
  const exact = before.data.equals(after.data);
  if (lossless && !exact) return { reason: 'Decoded RGBA differs, including invisible RGB' };
  if (encoded.length + 24 >= data.length) return { reason: 'No texture byte savings' };
  return { encoded, exact, width: before.width, height: before.height, alphaExact: true,
    sourceRGBAHash: sha256(before.data), candidateRGBAHash: sha256(after.data) };
}

async function textureChanges(json, ranges, profile, quality) {
  const receipt = [];
  if (!profile.startsWith('webp-')) return receipt;
  const roles = textureRoles(json);
  // Non-material texture extension consumers and alternates are conservatively unchanged.
  const hasExternalTextureRoles = (json.extensionsUsed ?? []).some(name => ['EXT_structural_metadata', 'EXT_mesh_features'].includes(name));
  const accessors = accessorViews(json);
  for (const [index, image] of (json.images ?? []).entries()) {
    const textureIds = (json.textures ?? []).flatMap((texture, id) => texture.source === index ? [id] : []);
    const alternateSource = (json.textures ?? []).some(texture => Object.values(texture.extensions ?? {}).some(extension => extension.source === index));
    const imageRange = ranges.find(range => !range.compressed && range.index === image.bufferView);
    const roleNames = textureIds.flatMap(id => [...(roles.get(id) ?? [])]);
    const row = { image: index, roles: [...new Set(roleNames)], sourceBytes: imageRange?.data.length ?? null, changed: false };
    receipt.push(row);
    if (!imageRange || !textureIds.length || alternateSource || hasExternalTextureRoles || accessors.has(image.bufferView) ||
        (json.images ?? []).some((other, id) => id !== index && other.bufferView === image.bufferView) ||
        textureIds.some(id => json.textures[id].extensions && Object.keys(json.textures[id].extensions).length)) {
      row.reason = 'Shared, alternate, external, or unsupported image'; continue;
    }
    if (profile === 'webp-quality' && (roleNames.some(role => role !== 'baseColorTexture') || textureIds.some(id => !roles.get(id)?.size))) {
      row.reason = 'Lossy encoding requires exclusively baseColorTexture use'; continue;
    }
    let result;
    try { result = await encodeWebp(imageRange.data, image.mimeType, profile, quality); }
    catch (error) { result = { reason: `Image verification failed: ${error.message}` }; }
    if (!result.encoded) { row.reason = result.reason; continue; }
    const { encoded, ...evidence } = result;
    imageRange.data = encoded;
    imageRange.def.byteLength = encoded.length;
    image.mimeType = 'image/webp';
    for (const id of textureIds) {
      const texture = json.textures[id];
      texture.extensions ??= {};
      texture.extensions[WEBP] = { source: index };
      delete texture.source;
    }
    requireExtension(json, WEBP);
    Object.assign(row, evidence, { changed: true, candidateBytes: encoded.length });
  }
  return receipt;
}

function repack(json, binary, ranges) {
  const segments = [];
  let length = 0, sourceEnd = 0;
  function append(data) { segments.push(data); length += data.length; }
  for (const range of ranges) {
    append(binary.subarray(sourceEnd, range.start));
    const padding = align(length) - length;
    if (padding) append(Buffer.alloc(padding));
    range.def.byteOffset = length;
    append(range.data);
    sourceEnd = range.end;
  }
  append(binary.subarray(sourceEnd, json.buffers[0].byteLength));
  json.buffers[0].byteLength = length;
  return Buffer.concat(segments, length);
}

function meshoptDecodedHash(bytes, view, index, label) {
  const { count, byteStride: stride, mode, filter = 'NONE' } = view.extensions[MESHOPT];
  const decodedLength = count * stride;
  if (!Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(stride) || stride <= 0 ||
      stride > 256 || !Number.isSafeInteger(decodedLength) || decodedLength !== view.byteLength ||
      decodedLength > MAX_MESHOPT_DECODED_BYTES ||
      (view.byteStride !== undefined && view.byteStride !== stride) ||
      !['ATTRIBUTES', 'TRIANGLES', 'INDICES'].includes(mode) ||
      !['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL'].includes(filter) ||
      (mode === 'ATTRIBUTES' && (stride % 4 || (filter === 'OCTAHEDRAL' && ![4, 8].includes(stride)) ||
        (filter === 'QUATERNION' && stride !== 8))) ||
      (mode !== 'ATTRIBUTES' && (![2, 4].includes(stride) || filter !== 'NONE' ||
        (mode === 'TRIANGLES' && count % 3)))) {
    throw new Error(`${label} meshopt bufferView ${index} has an invalid decode shape`);
  }
  try {
    let hash;
    for (const decoder of [MeshoptDecoder, PreviewDecoder]) {
      const decoded = Buffer.alloc(decodedLength);
      decoder.decodeGltfBuffer(decoded, count, stride, bytes, mode, filter);
      const digest = sha256(decoded);
      if (hash !== undefined && digest !== hash) throw new Error('Preview and compiler decoders disagree');
      hash = digest;
    }
    return hash;
  } catch (error) {
    throw new Error(`${label} meshopt bufferView ${index} could not be decoded: ${error.message}`);
  }
}

function rangeKey(index, compressed) {
  return `${index}:${compressed ? MESHOPT : 'raw'}`;
}

// Verify bytes from the assembled GLB, not from the encoder's temporary buffers.
// Exact decoded/raw view content plus exact accessor definitions preserves every
// accessor mapping, including interleaving, sparse storage, and implicit values.
function verifyFinalGeometryDelivery(candidateBytes, expectedJson, expectedBinary, ranges, geometry) {
  const actual = parseGLB(candidateBytes);
  if (JSON.stringify(actual.json) !== JSON.stringify(expectedJson)) {
    throw new Error('Final GLB JSON and accessor definitions differ from assembly');
  }
  const expectedRanges = new Map(ranges.map(range => [
    rangeKey(range.index, range.def === expectedJson.bufferViews[range.index].extensions?.[MESHOPT]), range.data,
  ]));
  const actualPhysical = physicalRanges(actual.json, actual.binary);
  const actualRanges = new Map(actualPhysical.map(range => [rangeKey(range.index, range.compressed), range.data]));
  if (expectedRanges.size !== ranges.length || actualRanges.size !== expectedRanges.size ||
      actualPhysical.length !== actualRanges.size) {
    throw new Error('Final GLB physical range inventory differs from assembly');
  }

  const encodedRows = new Map(geometry.map(row => [row.bufferView, row]));
  const decodedViews = [];
  const verifiedViews = new Set();
  let decodedTotal = 0;
  for (const [index, view] of (actual.json.bufferViews ?? []).entries()) {
    const extension = view.extensions?.[MESHOPT];
    if (!extension) {
      if (actualRanges.has(rangeKey(index, false))) verifiedViews.add(index);
      continue;
    }
    decodedTotal += view.byteLength;
    if (!Number.isSafeInteger(decodedTotal) || decodedTotal > MAX_MESHOPT_DECODED_BYTES) {
      throw new Error('Final meshopt geometry exceeds the 512 MiB decoded budget');
    }
    const key = rangeKey(index, true);
    const expectedBytes = expectedRanges.get(key);
    const actualBytes = actualRanges.get(key);
    if (!expectedBytes || !actualBytes) throw new Error(`Final meshopt bufferView ${index} has no physical range`);
    const row = encodedRows.get(index);
    if (row && (row.mode !== extension.mode || row.byteStride !== extension.byteStride ||
        row.count !== extension.count || row.sourceBytes !== view.byteLength ||
        row.candidateBytes !== extension.byteLength)) {
      throw new Error(`Final meshopt bufferView ${index} differs from its receipt layout`);
    }
    // Retained meshopt views have no new encoder receipt. Decode the untouched
    // preassembly source range so their logical content is checked as well.
    const expectedHash = row?.decodedHash ?? meshoptDecodedHash(expectedBytes, view, index, 'Retained source');
    const actualHash = meshoptDecodedHash(actualBytes, view, index, 'Final');
    if (actualHash !== expectedHash) throw new Error(`Final meshopt bufferView ${index} decoded hash mismatch`);
    decodedViews.push({ bufferView: index, decodedHash: actualHash });
    verifiedViews.add(index);
  }
  if (geometry.some(row => !decodedViews.some(view => view.bufferView === row.bufferView))) {
    throw new Error('Final GLB is missing a meshopt receipt view');
  }
  for (const [key, expected] of expectedRanges) {
    if (!actualRanges.get(key)?.equals(expected)) throw new Error(`Final GLB physical range ${key} differs from assembly`);
  }
  const accessors = actual.json.accessors ?? [];
  for (const [index, accessor] of accessors.entries()) {
    const references = [accessor.bufferView, accessor.sparse?.indices?.bufferView, accessor.sparse?.values?.bufferView];
    if (references.some(view => view !== undefined && !verifiedViews.has(view))) {
      throw new Error(`Final GLB accessor ${index} references an unverified bufferView`);
    }
  }
  // Also check gaps and BIN padding, which may be outside declared views.
  if (!actual.binary.subarray(0, expectedBinary.length).equals(expectedBinary) ||
      actual.binary.subarray(expectedBinary.length).some(byte => byte !== 0)) {
    throw new Error('Final GLB BIN bytes differ from assembly');
  }
  return { physicalRanges: actualRanges.size, meshoptViews: decodedViews, accessors: accessors.length };
}

/**
 * Compile an exact, extension-requiring delivery GLB or an explicitly gated lossy experiment.
 * Candidate bytes are returned for measurement; the selected bytes default to the intact source
 * unless a smaller candidate is byte/pixel-exact. No source or catalog storage is mutated.
 */
export async function compileGeometryDelivery(inputBytes, { profile = 'meshopt-exact', webpQuality = 90 } = {}) {
  if (!PROFILES.has(profile)) throw new Error(`Unknown geometry delivery profile: ${profile}`);
  if (!Number.isInteger(webpQuality) || webpQuality < 1 || webpQuality > 100) throw new Error('webpQuality must be an integer from 1 through 100');
  const sourceBytes = Buffer.from(inputBytes);
  const receipt = { profile, sourceSha256: sha256(sourceBytes), sourceBytes: sourceBytes.length,
    candidateSha256: sha256(sourceBytes), candidateBytes: sourceBytes.length, requiredExtensions: [],
    lossless: true, accessorExact: true, requiresVisualGate: false, accepted: false, geometry: [], textures: [], cache: [],
    finalReadback: null };
  let candidateBytes = sourceBytes;
  try {
    await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, PreviewDecoder.ready]);
    const { json, binary } = parseGLB(sourceBytes);
    receipt.requiredExtensions = [...(json.extensionsRequired ?? [])];
    const unknown = [...(json.extensionsUsed ?? []), ...(json.extensionsRequired ?? [])].find(name => !KNOWN_EXTENSIONS.has(name));
    if (unknown) throw new Error(`Unsupported extension ${unknown}`);
    const ranges = physicalRanges(json, binary);
    if (profile === 'meshopt-cache') receipt.cache = optimizeStaticTriangles(json, ranges);
    const uses = accessorViews(json);
    const imageViews = new Set((json.images ?? []).map(image => image.bufferView));
    for (const range of ranges) {
      const view = json.bufferViews[range.index];
      if (range.compressed || view.extensions || imageViews.has(range.index)) continue;
      const shape = geometryShape(view, uses.get(range.index), range.data.length);
      if (!shape) continue;
      const encoded = encodeExact(range.data, shape);
      if (encoded.length + 32 >= range.data.length) continue;
      const decodedHash = sha256(range.data);
      Object.assign(view, addVirtualRange(json, range.data.length));
      const extension = { buffer: 0, byteLength: encoded.length, ...shape };
      view.extensions = { [MESHOPT]: extension };
      range.def = extension;
      range.data = encoded;
      requireExtension(json, MESHOPT);
      receipt.geometry.push({ bufferView: range.index, ...shape, sourceBytes: view.byteLength,
        candidateBytes: encoded.length, decodedHash });
    }
    receipt.textures = await textureChanges(json, ranges, profile, webpQuality);
    if (receipt.cache.length || receipt.geometry.length || receipt.textures.some(texture => texture.changed)) {
      const packed = repack(json, binary, ranges);
      candidateBytes = writeGLB(json, packed);
      receipt.finalReadback = verifyFinalGeometryDelivery(candidateBytes, json, packed, ranges, receipt.geometry);
      for (const row of receipt.geometry) row.exact = true;
    }
    receipt.lossless = receipt.textures.every(texture => !texture.changed || texture.exact);
    receipt.accessorExact = receipt.cache.length === 0;
    receipt.requiresVisualGate = !receipt.lossless || !receipt.accessorExact;
    receipt.requiredExtensions = [...(json.extensionsRequired ?? [])];
    receipt.candidateBytes = candidateBytes.length;
    receipt.candidateSha256 = sha256(candidateBytes);
    receipt.accepted = candidateBytes.length < sourceBytes.length && !receipt.requiresVisualGate;
    receipt.reason = receipt.accepted ? 'Smaller exact delivery' : receipt.requiresVisualGate ? 'Visual confirmation required' : 'No net byte savings';
  } catch (error) {
    receipt.reason = `Intact source fallback: ${error.message}`;
    receipt.accepted = false;
    receipt.geometry = [];
    receipt.textures = [];
    receipt.cache = [];
    receipt.lossless = true;
    receipt.accessorExact = true;
    receipt.requiresVisualGate = false;
    receipt.finalReadback = null;
    receipt.candidateBytes = sourceBytes.length;
    receipt.candidateSha256 = receipt.sourceSha256;
    candidateBytes = sourceBytes;
  }
  return { sourceBytes, candidateBytes, bytes: receipt.accepted ? candidateBytes : sourceBytes, receipt };
}
