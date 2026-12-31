/** Exact, extension-free GLB image payload consolidation. Logical image,
 * material, sampler, accessor, mesh and node objects retain their identities. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const align = length => Math.ceil(length / 4) * 4;

function parse(bytes) {
  assert.ok(bytes.length >= 28 && bytes.readUInt32LE(0) === 0x46546c67 && bytes.readUInt32LE(4) === 2 &&
    bytes.readUInt32LE(8) === bytes.length, 'Expected a complete GLB version 2');
  const jsonLength = bytes.readUInt32LE(12);
  const offset = 20 + jsonLength;
  assert.ok(jsonLength % 4 === 0 && offset + 8 <= bytes.length && bytes.readUInt32LE(16) === 0x4e4f534a &&
    bytes.readUInt32LE(offset + 4) === 0x004e4942 && offset + 8 + bytes.readUInt32LE(offset) === bytes.length,
    'Unsupported GLB chunks');
  const json = JSON.parse(bytes.subarray(20, offset).toString('utf8'));
  const binary = bytes.subarray(offset + 8);
  const length = json.buffers?.[0]?.byteLength;
  assert.ok(json.buffers?.length === 1 && json.buffers[0].uri === undefined && Number.isSafeInteger(length) &&
    length >= 0 && length <= binary.length && binary.length - length <= 3, 'Unsupported GLB buffer');
  return { json, binary: binary.subarray(0, length) };
}

function encode(json, binary) {
  const jsonBytes = Buffer.from(JSON.stringify(json));
  const jsonLength = align(jsonBytes.length), binaryLength = align(binary.length);
  const output = Buffer.alloc(28 + jsonLength + binaryLength);
  output.writeUInt32LE(0x46546c67, 0);
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(jsonLength, 12);
  output.writeUInt32LE(0x4e4f534a, 16);
  output.fill(32, 20, 20 + jsonLength);
  jsonBytes.copy(output, 20);
  output.writeUInt32LE(binaryLength, 20 + jsonLength);
  output.writeUInt32LE(0x004e4942, 24 + jsonLength);
  binary.copy(output, 28 + jsonLength);
  return output;
}

function references(json) {
  assert.ok(!json.extensionsUsed?.length && !json.extensionsRequired?.length, 'Extension-bearing GLB requires separate review');
  const accessors = [], images = [], known = new Set(), paths = [];
  function add(object, collection, pointer) {
    if (object && Object.hasOwn(object, 'bufferView')) {
      collection.push(object); known.add(object); paths.push(pointer);
    }
  }
  for (const [index, accessor] of (json.accessors ?? []).entries()) {
    add(accessor, accessors, ['accessors', index]);
    add(accessor.sparse?.indices, accessors, ['accessors', index, 'sparse', 'indices']);
    add(accessor.sparse?.values, accessors, ['accessors', index, 'sparse', 'values']);
  }
  for (const [index, image] of (json.images ?? []).entries()) add(image, images, ['images', index]);
  // Unknown extension or opaque metadata may carry additional buffer references.
  // Refuse to renumber views when any such reference cannot be interpreted.
  function visit(object) {
    if (!object || typeof object !== 'object') return;
    assert.ok(!Object.hasOwn(object, 'bufferView') || known.has(object), 'Unknown bufferView reference');
    assert.ok(!object.extensions || !Object.keys(object.extensions).length, 'Unsupported embedded extension');
    for (const value of Object.values(object)) visit(value);
  }
  visit(json);
  const all = [...accessors, ...images];
  for (const reference of all) {
    assert.ok(Number.isInteger(reference.bufferView) && json.bufferViews?.[reference.bufferView], 'Invalid bufferView reference');
  }
  return { accessors, images, all, paths };
}

const atPointer = (json, pointer) => pointer.reduce((object, key) => object[key], json);

function viewProperties(view) {
  const metadata = { ...view };
  delete metadata.byteOffset;
  return metadata;
}

function viewBytes(model, index) {
  const view = model.json.bufferViews[index], start = view.byteOffset ?? 0;
  return model.binary.subarray(start, start + view.byteLength);
}

function physicalRanges(model) {
  const ranges = (model.json.bufferViews ?? []).map((view, index) => {
    const start = view.byteOffset ?? 0, end = start + view.byteLength;
    assert.ok(view.buffer === 0 && !view.extensions && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start >= 0 && end > start && end <= model.binary.length, 'Unsupported physical bufferView');
    const data = viewBytes(model, index);
    return { index, start, end, view, data, metadata: viewProperties(view), digest: sha(data) };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    assert.ok(ranges[i - 1].end <= ranges[i].start, 'Overlapping physical bufferViews');
  }
  return ranges;
}

// Three r160 GLTFLoader caches by embedded image bufferView and sampler
// index (including undefined), then assignTexture mutates colorSpace on that
// cached Texture. Preserve role isolation across every image view alias.
function textureUsageByView(json) {
  const roles = new Map(), usage = new Map();
  function record(info, role) {
    if (!info) return;
    assert.ok(Number.isInteger(info.index) && json.textures?.[info.index], 'Invalid material texture reference');
    const set = roles.get(info.index) ?? new Set();
    set.add(role); roles.set(info.index, set);
  }
  for (const material of json.materials ?? []) {
    record(material.pbrMetallicRoughness?.baseColorTexture, 'base-color');
    record(material.pbrMetallicRoughness?.metallicRoughnessTexture, 'metallic-roughness');
    record(material.normalTexture, 'normal');
    record(material.occlusionTexture, 'occlusion');
    record(material.emissiveTexture, 'emissive');
  }
  for (const [index, texture] of (json.textures ?? []).entries()) {
    const image = json.images?.[texture.source];
    assert.ok(Number.isInteger(texture.source) && image, 'Unknown texture image source');
    assert.ok(texture.sampler === undefined || (Number.isInteger(texture.sampler) && json.samplers?.[texture.sampler]), 'Invalid texture sampler');
    if (image.bufferView === undefined) continue;
    const sampler = texture.sampler ?? 'default';
    const samplers = usage.get(image.bufferView) ?? new Map();
    const set = samplers.get(sampler) ?? new Set();
    for (const role of roles.get(index) ?? []) set.add(role);
    samplers.set(sampler, set); usage.set(image.bufferView, samplers);
  }
  return usage;
}

function compatibleUsage(group, candidate) {
  for (const [sampler, roles] of candidate) {
    const other = group.get(sampler);
    if (!other) continue;
    // A previously unused image may join a group, but the group's aggregate
    // role now constrains every subsequent alias. Never bridge mixed roles.
    if (roles.size > 1 || other.size > 1) return false;
    if (roles.size && other.size && !other.has(roles.values().next().value)) return false;
  }
  return true;
}

function mergeUsage(group, candidate) {
  for (const [sampler, roles] of candidate) {
    const aggregate = group.get(sampler) ?? new Set();
    for (const role of roles) aggregate.add(role);
    group.set(sampler, aggregate);
  }
}

function findDuplicates(ranges, refs, json) {
  const usage = textureUsageByView(json);
  const imageUses = new Map(), accessorViews = new Set(refs.accessors.map(a => a.bufferView));
  for (const image of refs.images) {
    const mimes = imageUses.get(image.bufferView) ?? [];
    mimes.push(image.uri === undefined ? image.mimeType : null);
    imageUses.set(image.bufferView, mimes);
  }
  const canonical = new Map(), aliases = new Map(), duplicates = [];
  for (const entry of ranges) {
    const { index, data, view } = entry;
    const mimes = imageUses.get(index);
    // Keep shared accessor/image ranges, distinct target/stride semantics,
    // and metadata-bearing views intact. Only embedded JPEG/PNG data qualifies.
    if (!mimes?.length || accessorViews.has(index) || view.target !== undefined || view.byteStride !== undefined || view.extras !== undefined) continue;
    const mime = mimes[0];
    if (!mimes.every(value => value === mime) || !['image/png', 'image/jpeg'].includes(mime)) continue;
    if (mime === 'image/png') assert.ok(data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'Invalid PNG signature');
    if (mime === 'image/jpeg') assert.ok(data[0] === 255 && data[1] === 216, 'Invalid JPEG signature');
    const key = JSON.stringify([mime, entry.digest, entry.metadata]);
    const groups = canonical.get(key) ?? [];
    const candidateUsage = usage.get(index) ?? new Map();
    const group = groups.find(group => compatibleUsage(group.usage, candidateUsage));
    if (!group) {
      const aggregate = new Map();
      mergeUsage(aggregate, candidateUsage);
      groups.push({ entry, usage: aggregate }); canonical.set(key, groups); continue;
    }
    const prior = group.entry;
    assert.ok(prior.data.equals(data), 'Duplicate hash failed exact byte comparison');
    assert.deepEqual(prior.metadata, entry.metadata);
    mergeUsage(group.usage, candidateUsage);
    aliases.set(index, prior.index);
    duplicates.push({ removedView: index, canonicalView: prior.index, bytes: data.length, sha256: entry.digest, mime });
  }
  return { aliases, duplicates };
}

function assemble(original, ranges, aliases, refs) {
  const next = structuredClone(original.json);
  const kept = original.json.bufferViews.map((_, index) => index).filter(index => !aliases.has(index));
  const mapped = new Map(kept.map((old, index) => [old, index]));
  for (const [alias, canonical] of aliases) mapped.set(alias, mapped.get(canonical));
  next.bufferViews = kept.map(index => structuredClone(original.json.bufferViews[index]));
  for (const pointer of refs.paths) { const reference = atPointer(next, pointer); reference.bufferView = mapped.get(reference.bufferView); }

  const parts = [], gaps = [];
  let cursor = 0, length = 0;
  function append(bytes) { parts.push(bytes); length += bytes.length; }
  function appendGap(start, end) {
    if (end > start) gaps.push({ start, end, destination: length });
    append(original.binary.subarray(start, end));
  }
  for (const range of ranges) {
    // Preserve all unclaimed source bytes, including gaps and alignment.
    appendGap(cursor, range.start);
    cursor = range.end;
    if (aliases.has(range.index)) continue;
    const pad = (range.start % 4 - length % 4 + 4) % 4;
    append(Buffer.alloc(pad));
    next.bufferViews[mapped.get(range.index)].byteOffset = length;
    append(range.data);
  }
  appendGap(cursor, original.binary.length);
  next.buffers[0].byteLength = length;
  const bytes = encode(next, Buffer.concat(parts, length));
  return { bytes, mapped, gaps, json: next };
}

function verify(original, compiled, ranges, refs) {
  const assembled = parse(compiled.bytes);
  assert.deepEqual(assembled.json, compiled.json, 'Assembled JSON changed');
  const sourceViews = new Map(ranges.map(range => [range.index, range]));
  const candidateViews = new Map(physicalRanges(assembled).map(range => [range.index, range]));
  for (const gap of compiled.gaps) {
    assert.ok(original.binary.subarray(gap.start, gap.end).equals(assembled.binary.subarray(gap.destination,
      gap.destination + gap.end - gap.start)), 'Unclaimed source bytes changed');
  }
  // Every original view, not only the referenced images, must recover its
  // exact bytes and metadata from the independently reparsed candidate.
  for (const range of ranges) {
    const index = compiled.mapped.get(range.index), candidate = candidateViews.get(index);
    assert.deepEqual(candidate.metadata, range.metadata, 'View semantics changed');
    assert.ok(candidate.data.equals(range.data), 'View payload changed');
    assert.equal(candidate.start % 4, range.start % 4, 'View alignment changed');
  }
  for (const pointer of refs.paths) {
    const sourceIndex = atPointer(original.json, pointer).bufferView;
    const candidateIndex = atPointer(assembled.json, pointer).bufferView;
    assert.equal(candidateIndex, compiled.mapped.get(sourceIndex), 'Reference index changed');
    assert.equal(sourceViews.get(sourceIndex).digest, candidateViews.get(candidateIndex).digest, 'Referenced payload changed');
  }
  // Normalize by cached per-view descriptor and digest, rather than rescanning
  // and rehashing a large image for every material/accessor reference.
  function canonical(model, views) {
    const json = structuredClone(model.json);
    for (const pointer of refs.paths) {
      const reference = atPointer(json, pointer);
      const view = views.get(reference.bufferView);
      reference.bufferView = { metadata: view.metadata, sha256: view.digest };
    }
    delete json.bufferViews;
    delete json.buffers[0].byteLength;
    return json;
  }
  assert.deepEqual(canonical(original, sourceViews), canonical(assembled, candidateViews), 'Scene, material, sampler or accessor relationships changed');
}

export function compileExactImageDedup(inputBytes) {
  const source = Buffer.from(inputBytes);
  const receipt = { profile: 'exact-image-dedup', sourceSha256: sha(source), sourceBytes: source.length,
    candidateSha256: sha(source), candidateBytes: source.length, accepted: false, requiredExtensions: [],
    lossless: true, accessorExact: true, requiresVisualGate: false, duplicates: [], verifiedViews: 0 };
  try {
    const original = parse(source), refs = references(original.json), ranges = physicalRanges(original);
    const { aliases, duplicates } = findDuplicates(ranges, refs, original.json);
    if (!duplicates.length) { receipt.reason = 'No duplicate embedded image payloads'; return { bytes: source, receipt }; }
    const compiled = assemble(original, ranges, aliases, refs);
    verify(original, compiled, ranges, refs);
    receipt.duplicates = duplicates;
    receipt.verifiedViews = ranges.length;
    if (compiled.bytes.length >= source.length) { receipt.reason = 'No net byte savings'; return { bytes: source, receipt }; }
    receipt.accepted = true;
    receipt.candidateBytes = compiled.bytes.length;
    receipt.candidateSha256 = sha(compiled.bytes);
    receipt.reason = 'Smaller exact embedded image delivery';
    return { bytes: compiled.bytes, receipt };
  } catch (error) {
    receipt.reason = `Intact source fallback: ${error.message}`;
    receipt.duplicates = [];
    receipt.verifiedViews = 0;
    return { bytes: source, receipt };
  }
}
