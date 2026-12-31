/** Append inferred PBR maps while keeping the original GLB binary, UVs and alpha intact. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { parseGlb } = require('./plantEnhancement');
const LIMIT = 256 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137,80,78,71,13,10,26,10]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const align4 = size => Math.ceil(size / 4) * 4;
// Exact verified catalog geometry profiles. U < 0.48 is wood; U > 0.48
// is foliage for oak/maple. The fern has a separately calibrated rectangular atlas.
// See animation_geometry.py, growth_maple_profile.py, and pbr_maps_fern.py.
const CALIBRATED_ATLASES = {
  '94b709b81c799fa7890d97bd722a9afe21a00219dfa128807602d885aa307e71': 'english-oak',
  'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664': 'japanese-laceleaf-maple',
  '7685319cf74b29f36c413e9a6ffbdff09903ccfbbf52349c0765a6016aab8d63': 'bird-nest-fern'
};

function readImage(json, bin, slot) {
  const texture = json.textures?.[slot?.index];
  const image = json.images?.[texture?.source];
  const view = json.bufferViews?.[image?.bufferView];
  const start = view?.byteOffset || 0;
  const length = view?.byteLength;
  if (!texture || texture.extensions || !image || !['image/png','image/jpeg'].includes(image.mimeType) ||
      !view || view.buffer !== 0 || view.extensions || view.target || view.byteStride ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 ||
      start + length > json.buffers[0].byteLength || start + length > bin.length) return null;
  return { texture, image, bytes: bin.subarray(start, start + length) };
}

function dimensions(bytes, mimeType) {
  if (mimeType === 'image/png' && bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mimeType !== 'image/jpeg' || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return {};
  const frameMarkers = new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf]);
  for (let cursor = 2; cursor + 4 <= bytes.length;) {
    if (bytes[cursor++] !== 0xff) break;
    const marker = bytes[cursor++];
    if (marker === 0xff) { cursor--; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    const size = bytes.readUInt16BE(cursor);
    if (size < 2 || cursor + size > bytes.length) break;
    if (frameMarkers.has(marker) && size >= 7) return { width: bytes.readUInt16BE(cursor + 5), height: bytes.readUInt16BE(cursor + 3) };
    cursor += size;
  }
  return {};
}

function slotInfo(json, bin, slot) {
  if (!slot) return { present: false };
  const embedded = readImage(json, bin, slot);
  return { present: true, textureIndex: slot.index, texCoord: slot.texCoord || 0,
    sourceIndex: embedded?.texture.source, mimeType: embedded?.image.mimeType,
    bytes: embedded?.bytes.length, supported: !!embedded,
    ...(embedded ? dimensions(embedded.bytes, embedded.image.mimeType) : {}) };
}

const SPLIT_SOURCE_HASHES = new Set([
  'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664', // Original maple
  'd44e031434915d8a41f90164546e40a0c9bf57649169d76df96b13a1d14b0c5d', // Verified V4 maple
  '6372279e7d3f6648d3a77fc5ba5c4575ed04fb0a1a9d875236b04950cc336028' // Packaged V4 maple
]);

function inspectPbr(bytes) {
  const { json, remaining } = parseGlb(bytes);
  const bin = remaining.subarray(8, 8 + remaining.readUInt32LE(0));
  return { canSplitBarkLeaf: SPLIT_SOURCE_HASHES.has(hash(bytes)), materials: (json.materials || []).map((material, materialIndex) => ({
    materialIndex, name: material.name || `Material ${materialIndex + 1}`,
    baseColor: slotInfo(json, bin, material.pbrMetallicRoughness?.baseColorTexture),
    normal: slotInfo(json, bin, material.normalTexture),
    metallicRoughness: slotInfo(json, bin, material.pbrMetallicRoughness?.metallicRoughnessTexture),
    occlusion: slotInfo(json, bin, material.occlusionTexture),
    unlit: !!material.extensions?.KHR_materials_unlit
  })) };
}

async function pythonExecutable() {
  const roots = [process.env.ISCAPE_PLANT_MFLUX_HOME, path.join(os.homedir(), 'AI/plant-enhancement/mflux'),
    path.join(os.homedir(), 'Developer/_out/2026-12-28-local-botanical-benchmark/mflux')].filter(Boolean);
  for (const candidate of [process.env.ISCAPE_PLANT_PYTHON, ...roots.map(root => path.join(root, '.venv/bin/python'))].filter(Boolean)) {
    try { await fs.access(candidate, require('node:fs').constants.X_OK); return candidate; }
    catch { /* Try the next isolated local environment. */ }
  }
  throw new Error('PBR map generation requires the local Python worker with Pillow and NumPy. Configure ISCAPE_PLANT_PYTHON.');
}

async function generateMaps(source, profile, maps, calibration) {
  const executable = await pythonExecutable();
  const workerName = calibration || maps.includes('albedo') || profile === 'bark' ? 'pbr_maps_fern.py' : 'pbr_maps.py';
  const worker = path.join(__dirname, 'plant-worker', workerName).replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [worker, profile, maps.join(','), calibration || ''], { stdio: ['pipe','pipe','pipe'] });
    const chunks = [];
    let total = 0, stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4096); });
    child.stdout.on('data', data => {
      total += data.length;
      if (total > LIMIT) child.kill('SIGKILL');
      else chunks.push(data);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Local PBR map generation failed. ${stderr.trim()}`));
      try {
        const output = Buffer.concat(chunks);
        if (output.length < 16) throw new Error('Invalid PBR worker response.');
        const normalLength = output.readUInt32LE(0), roughnessLength = output.readUInt32LE(4), albedoLength = output.readUInt32LE(8), evidenceLength = output.readUInt32LE(12);
        const evidenceStart = 16 + normalLength + roughnessLength + albedoLength;
        if (output.length !== evidenceStart + evidenceLength || evidenceLength > 8192) throw new Error('Invalid PBR worker response.');
        const normal = output.subarray(16, 16 + normalLength);
        const roughness = output.subarray(16 + normalLength, 16 + normalLength + roughnessLength);
        const albedo = output.subarray(16 + normalLength + roughnessLength, evidenceStart);
        for (const [name, bytes] of Object.entries({ normal, roughness, albedo })) {
          if (maps.includes(name) ? !bytes.subarray(0,8).equals(PNG_SIGNATURE) : bytes.length !== 0) throw new Error('Unexpected PBR worker map.');
        }
        resolve({ normal, roughness, albedo, evidence: JSON.parse(output.subarray(evidenceStart).toString()) });
      } catch (error) { reject(error); }
    });
    child.stdin.end(source);
  });
}

function encodeGlb(json, bin) {
  const raw = Buffer.from(JSON.stringify(json));
  const padded = Buffer.alloc(align4(raw.length), 0x20);
  raw.copy(padded);
  const header = Buffer.alloc(20), tail = Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67,0);
  header.writeUInt32LE(2,4);
  header.writeUInt32LE(28 + padded.length + bin.length,8);
  header.writeUInt32LE(padded.length,12);
  header.writeUInt32LE(0x4e4f534a,16);
  tail.writeUInt32LE(bin.length,0);
  tail.writeUInt32LE(0x004e4942,4);
  return Buffer.concat([header,padded,tail,bin]);
}

// These exact maple revisions share this verified 1024px UV layout. Keep the
// source vertex and texture buffers, and append only two role index streams.
function deriveMaterialSplit(bytes) {
  const sourceSha256 = hash(bytes);
  if (!SPLIT_SOURCE_HASHES.has(sourceSha256)) throw new Error('Bark/leaf separation requires a verified exact maple model.');
  const { json, remaining } = parseGlb(bytes);
  const bin = remaining.subarray(8);
  const primitive = json.meshes[0]?.primitives?.[0];
  const material = json.materials?.[0];
  if (remaining.readUInt32LE(0) !== bin.length || json.meshes.length !== 1 ||
      json.meshes[0].primitives.length !== 1 || json.materials.length !== 1 ||
      (primitive.mode ?? 4) !== 4 || primitive.material !== 0 || material.alphaMode !== 'MASK' ||
      material.pbrMetallicRoughness?.baseColorTexture?.extensions ||
      (material.pbrMetallicRoughness?.baseColorTexture?.texCoord ?? 0) !== 0) {
    throw new Error('Unsupported bark/leaf atlas or mesh layout.');
  }
  function accessorData(index, componentType, type, size) {
    const accessor = json.accessors[index];
    const view = json.bufferViews[accessor?.bufferView];
    const start = (view?.byteOffset ?? 0) + (accessor?.byteOffset ?? 0);
    const count = accessor?.count;
    if (!accessor || !view || accessor.componentType !== componentType || accessor.type !== type ||
        accessor.sparse || accessor.normalized || view.buffer !== 0 || view.extensions ||
        (view.byteStride ?? size) !== size || !Number.isSafeInteger(count) || count <= 0 ||
        start < (view.byteOffset ?? 0) || start + count * size > (view.byteOffset ?? 0) + view.byteLength ||
        start + count * size > json.buffers[0].byteLength) throw new Error('Unsupported bark/leaf accessor.');
    return [bin.subarray(start, start + count * size), count];
  }
  const [uv, vertexCount] = accessorData(primitive.attributes.TEXCOORD_0, 5126, 'VEC2', 8);
  const [indices, indexCount] = accessorData(primitive.indices, 5123, 'SCALAR', 2);
  if (indexCount % 3) throw new Error('Invalid triangle index count.');
  const partitions = { bark: [], leaf: [] };
  for (let offset = 0; offset < indices.length; offset += 6) {
    const face = [0, 2, 4].map(delta => indices.readUInt16LE(offset + delta));
    const u = face.map(index => {
      if (index >= vertexCount) throw new Error('Invalid triangle vertex.');
      return uv.readFloatLE(index * 8);
    });
    const lo = Math.min(...u), hi = Math.max(...u);
    if (lo >= 0 && hi < 491 / 1024) partitions.bark.push(...face);
    else if (lo >= 493 / 1024 && hi <= 1) partitions.leaf.push(...face);
    else throw new Error('Ambiguous or mixed bark/leaf triangle.');
  }
  if (partitions.bark.length !== 10335 * 3 || partitions.leaf.length !== 5568 * 3) {
    throw new Error('Bark/leaf counts do not match the verified atlas.');
  }
  const chunks = [bin];
  let offset = bin.length;
  const primitives = [];
  for (const [role, values] of Object.entries(partitions)) {
    const materialIndex = primitives.length;
    const namedMaterial = { ...structuredClone(material), name: role === 'bark' ? 'Bark' : 'Leaf' };
    json.materials[materialIndex] = namedMaterial;
    const data = Buffer.alloc(align4(values.length * 2));
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < values.length; i++) {
      data.writeUInt16LE(values[i], i * 2);
      min = Math.min(min, values[i]); max = Math.max(max, values[i]);
    }
    const bufferView = json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: values.length * 2, target: 34963 }) - 1;
    const accessor = json.accessors.push({ bufferView, componentType: 5123, count: values.length, type: 'SCALAR', min: [min], max: [max] }) - 1;
    primitives.push({ ...primitive, material: materialIndex, indices: accessor });
    chunks.push(data);
    offset += data.length;
  }
  json.meshes[0].primitives = primitives;
  json.buffers[0].byteLength = offset;
  const output = encodeGlb(json, Buffer.concat(chunks));
  if (output.length > LIMIT) throw new Error('Material split candidate exceeds 256 MB.');
  const check = parseGlb(output);
  if (!check.remaining.subarray(8, 8 + bin.length).equals(bin)) throw new Error('Original binary data changed.');
  return { output, evidence: {
    method: 'Exact maple UV atlas triangle partition', sourceSha256, candidateSha256: hash(output),
    originalBinaryPrefixSha256: hash(bin), originalBinaryPrefixBytes: bin.length,
    barkTriangles: partitions.bark.length / 3, leafTriangles: partitions.leaf.length / 3,
    originalGeometryAndUVsPreserved: true, originalAlphaPreserved: true,
    originalMapBindingsPreserved: true, independentMaterials: true, measuredPhysicalProperties: false
  } };
}

async function generateRoleMaps(albedo, normal, roughness) {
  const executable = await pythonExecutable();
  const worker = path.join(__dirname, 'plant-worker', 'pbr_role_maps.py').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  const inputs = [albedo, normal, roughness];
  const header = Buffer.alloc(12);
  inputs.forEach((bytes, index) => header.writeUInt32LE(bytes.length, index * 4));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [worker], { stdio: ['pipe','pipe','pipe'] });
    const chunks = [];
    let total = 0, stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4096); });
    child.stdout.on('data', data => {
      total += data.length;
      if (total > LIMIT) child.kill('SIGKILL');
      else chunks.push(data);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Role-specific PBR generation failed. ${stderr.trim()}`));
      try {
        const response = Buffer.concat(chunks);
        if (response.length < 20) throw new Error('Invalid role map response.');
        const lengths = Array.from({ length: 5 }, (_, index) => response.readUInt32LE(index * 4));
        if (20 + lengths.reduce((sum, length) => sum + length, 0) !== response.length || lengths[4] > 8192) throw new Error('Invalid role map framing.');
        let offset = 20;
        const fields = lengths.map(length => { const field = response.subarray(offset, offset + length); offset += length; return field; });
        if (fields.slice(0,4).some(field => !field.subarray(0,8).equals(PNG_SIGNATURE))) throw new Error('Invalid role PNG map.');
        resolve({ bark: { normal: fields[0], roughness: fields[1] }, leaf: { normal: fields[2], roughness: fields[3] }, evidence: JSON.parse(fields[4].toString()) });
      } catch (error) { reject(error); }
    });
    child.stdin.end(Buffer.concat([header, ...inputs]));
  });
}

// Bake the defaults into separate core glTF maps. Unit binding factors are
// intentional for USD Preview Surface parity; material editing can still
// adjust either slot independently in the desktop workspace.
async function deriveRoleMaterialSplit(bytes) {
  const partition = deriveMaterialSplit(bytes);
  const { json, remaining } = parseGlb(partition.output);
  const bin = remaining.subarray(8);
  const sourceMaterial = json.materials[0];
  const pbr = sourceMaterial.pbrMetallicRoughness;
  const albedo = readImage(json, bin, pbr.baseColorTexture);
  if (!albedo || albedo.image.mimeType !== 'image/png') throw new Error('Role tuning requires the verified maple PNG atlas.');
  let normal = readImage(json, bin, sourceMaterial.normalTexture)?.bytes;
  let roughness = readImage(json, bin, pbr.metallicRoughnessTexture)?.bytes;
  if (!normal || !roughness) {
    const generated = await generateMaps(albedo.bytes, 'mixed', ['normal','roughness'], 'japanese-laceleaf-maple');
    normal = generated.normal; roughness = generated.roughness;
  }
  const result = await generateRoleMaps(albedo.bytes, normal, roughness);
  const chunks = [bin];
  let offset = bin.length;
  const roleMaps = {};
  for (const material of json.materials) {
    const role = material.name.toLowerCase();
    const maps = result[role];
    const rolePbr = material.pbrMetallicRoughness;
    const binding = rolePbr.baseColorTexture;
    roleMaps[role] = {};
    for (const [name, data] of Object.entries(maps)) {
      const padded = Buffer.alloc(align4(data.length)); data.copy(padded);
      const view = json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: data.length }) - 1;
      const imageIndex = json.images.push({ name: `${material.name} inferred ${name}`, mimeType: 'image/png', bufferView: view }) - 1;
      const textureIndex = json.textures.push({ source: imageIndex, sampler: albedo.texture.sampler }) - 1;
      if (name === 'normal') material.normalTexture = { ...binding, index: textureIndex, scale: 1 };
      else rolePbr.metallicRoughnessTexture = { ...binding, index: textureIndex };
      roleMaps[role][name] = { imageIndex, textureIndex, sha256: hash(data), bytes: data.length };
      chunks.push(padded); offset += padded.length;
    }
    rolePbr.roughnessFactor = 1;
    rolePbr.metallicFactor = 0;
  }
  json.buffers[0].byteLength = offset;
  const output = encodeGlb(json, Buffer.concat(chunks));
  if (output.length > LIMIT) throw new Error('Role material candidate exceeds 256 MB.');
  if (!parseGlb(output).remaining.subarray(8, 8 + bin.length).equals(bin)) throw new Error('Split binary data changed.');
  return { output, evidence: { ...partition.evidence,
    method: 'Exact maple UV triangle partition and separately encoded dielectric role maps',
    candidateSha256: hash(output), originalMapBindingsPreserved: false, originalBaseColorBindingPreserved: true,
    originalBaseColorAndGeometryPreserved: true, inferredMaterialMaps: true, roleMaps,
    roleOptics: result.evidence, sourceAlbedoSha256: hash(albedo.bytes),
    priorNormalSha256: hash(normal), priorRoughnessSha256: hash(roughness),
    limitations: 'Role-specific surface estimates from source imagery and prior roughness review. Encoded statistics describe texture data rather than measured material properties. Desktop optical appearance and native device playback require visual review.'
  } };
}

async function derivePbr(bytes, recipe) {
  const { materialIndex, profile, maps } = recipe || {};
  if (!['leaf','bark','mixed'].includes(profile) || !Array.isArray(maps) || !maps.length ||
      maps.some(map => !['normal','roughness','albedo'].includes(map)) || new Set(maps).size !== maps.length) throw new Error('Choose a PBR material profile and missing maps.');
  const { json, remaining } = parseGlb(bytes);
  if (remaining.length !== remaining.readUInt32LE(0) + 8) throw new Error('PBR generation requires a single binary chunk.');
  const bin = remaining.subarray(8);
  const material = json.materials?.[materialIndex];
  if (!Number.isInteger(materialIndex) || materialIndex < 0 || !material) throw new Error('Choose a material in this model.');
  if (material.extensions?.KHR_materials_unlit) throw new Error('Unlit materials cannot display PBR maps.');
  const pbr = material.pbrMetallicRoughness;
  const slot = pbr?.baseColorTexture;
  const source = readImage(json, bin, slot);
  if (!source) throw new Error('This material requires a supported embedded PNG or JPEG base-color atlas.');
  // Appending maps is safe for shared atlases, but the source UV mapping must be transferable exactly.
  if (Object.keys(slot.extensions || {}).some(key => key !== 'KHR_texture_transform')) throw new Error('This material uses an unsupported base-color UV extension.');
  const requested = maps.filter(name => name === 'albedo' || (name === 'normal' ? !material.normalTexture : !pbr.metallicRoughnessTexture));
  if (!requested.length) throw new Error('The selected maps already exist. Existing maps remain available for material editing.');
  const sourceHash = hash(bytes);
  const calibration = profile === 'mixed' && materialIndex === 0 && (slot.texCoord || 0) === 0 &&
    !slot.extensions?.KHR_texture_transform ? CALIBRATED_ATLASES[sourceHash] : null;
  const result = await generateMaps(source.bytes, profile, requested, calibration);
  const chunks = [bin];
  let offset = bin.length;
  const mapEvidence = {};
  for (const name of requested) {
    const data = result[name];
    const padded = Buffer.alloc(align4(data.length));
    data.copy(padded);
    const viewIndex = json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: data.length }) - 1;
    const imageIndex = json.images.push({ name: `Inferred ${profile} ${name}`, bufferView: viewIndex, mimeType: 'image/png' }) - 1;
    const textureIndex = json.textures.push({ source: imageIndex, sampler: source.texture.sampler }) - 1;
    const binding = { ...slot, index: textureIndex };
    if (name === 'normal') {
      material.normalTexture = { ...binding, scale: 1 };
    } else if (name === 'albedo') {
      pbr.baseColorTexture = binding;
    } else {
      pbr.metallicRoughnessTexture = binding;
      // glTF roughness is G, metallic is B. Derived maps are dielectric (metallic = 0).
      pbr.roughnessFactor = 1;
      pbr.metallicFactor = 0;
    }
    chunks.push(padded);
    offset += padded.length;
    mapEvidence[name] = { textureIndex, imageIndex, sha256: hash(data), bytes: data.length };
  }
  json.buffers[0].byteLength = offset;
  const output = encodeGlb(json, Buffer.concat(chunks));
  if (output.length > LIMIT) throw new Error('PBR candidate exceeds 256 MB.');
  const check = parseGlb(output);
  if (!check.remaining.subarray(8, 8 + bin.length).equals(bin)) throw new Error('Original binary data changed.');
  return { output, evidence: {
    ...result.evidence, materialIndex, profile, sourceSha256: sourceHash, sourceAtlasSha256: hash(source.bytes),
    candidateSha256: hash(output), originalBinaryPrefixSha256: hash(bin), originalBinaryPrefixBytes: bin.length,
    maps: mapEvidence, existingMapSlotsUntouched: maps.filter(name => !requested.includes(name)),
    originalBaseColorAndGeometryPreserved: !requested.includes('albedo'), originalGeometryAndUVsPreserved: true, originalAlphaPreserved: true, inferredMaterialMaps: true, measuredPhysicalProperties: false
  } };
}

async function canonicalMap(imageBytes, sourceDimensions, slot) {
  if (!Buffer.isBuffer(imageBytes) || !imageBytes.length || imageBytes.length > 128 * 1024 * 1024) throw new Error('Choose a local PNG or JPEG map under 128 MB.');
  const executable = await pythonExecutable();
  const worker = path.join(__dirname, 'plant-worker/pbr_attachment.py').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [worker, String(sourceDimensions.width), String(sourceDimensions.height), slot], { stdio: ['pipe','pipe','pipe'] });
    const chunks = [];
    let total = 0, stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', data => {
      total += data.length;
      if (total > 128 * 1024 * 1024 + 4) child.kill('SIGKILL');
      else chunks.push(data);
    });
    child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4096); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Local map validation failed. ${stderr.trim()}`));
      const response = Buffer.concat(chunks);
      if (response.length < 12 || response.readUInt32LE(0) !== response.length - 4 || !response.subarray(4,12).equals(PNG_SIGNATURE)) return reject(new Error('Invalid attached map worker response.'));
      resolve(response.subarray(4));
    });
    child.stdin.end(imageBytes);
  });
}

async function derivePbrMapAttachment(bytes, recipe, imageBytes) {
  const { materialIndex, slot } = recipe || {};
  if (!['normal','metallicRoughness','occlusion'].includes(slot)) throw new Error('Choose normal, packed metallic-roughness, or ambient occlusion.');
  const { json, remaining } = parseGlb(bytes);
  if (remaining.length !== remaining.readUInt32LE(0) + 8) throw new Error('Map attachment requires a single binary chunk.');
  const bin = remaining.subarray(8);
  const material = json.materials?.[materialIndex];
  if (!Number.isInteger(materialIndex) || materialIndex < 0 || !material) throw new Error('Choose a material in this model.');
  if (material.extensions?.KHR_materials_unlit) throw new Error('Unlit materials cannot display PBR maps.');
  const pbr = material.pbrMetallicRoughness;
  const baseColor = pbr?.baseColorTexture;
  const source = readImage(json, bin, baseColor);
  if (!source) throw new Error('This material requires a supported embedded PNG or JPEG base-color atlas.');
  if (Object.keys(baseColor.extensions || {}).some(key => key !== 'KHR_texture_transform')) throw new Error('This material uses an unsupported base-color UV extension.');
  const sourceDimensions = dimensions(source.bytes, source.image.mimeType);
  if (!sourceDimensions.width || !sourceDimensions.height || sourceDimensions.width * sourceDimensions.height > 32_000_000) throw new Error('Unsupported source atlas dimensions.');
  const data = await canonicalMap(imageBytes, sourceDimensions, slot);
  const padded = Buffer.alloc(align4(data.length));
  data.copy(padded);
  const viewIndex = json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: data.length }) - 1;
  const imageIndex = json.images.push({ name: `Attached ${slot}`, bufferView: viewIndex, mimeType: 'image/png' }) - 1;
  const textureIndex = json.textures.push({ source: imageIndex, sampler: source.texture.sampler }) - 1;
  const binding = { ...baseColor, index: textureIndex };
  const previous = slot === 'normal' ? material.normalTexture : slot === 'occlusion' ? material.occlusionTexture : pbr.metallicRoughnessTexture;
  if (slot === 'normal') {
    material.normalTexture = { ...binding, scale: 1 };
  } else if (slot === 'occlusion') {
    material.occlusionTexture = { ...binding, strength: 1 };
  } else {
    pbr.metallicRoughnessTexture = binding;
    pbr.roughnessFactor = 1;
    pbr.metallicFactor = 1;
  }
  json.buffers[0].byteLength = bin.length + padded.length;
  const output = encodeGlb(json, Buffer.concat([bin, padded]));
  if (output.length > LIMIT) throw new Error('Attached map exceeds the GLB size limit.');
  const check = parseGlb(output);
  if (!check.remaining.subarray(8, 8 + bin.length).equals(bin)) throw new Error('Original binary data changed.');
  const channels = { normal: 'RGB tangent-space +Y', metallicRoughness: 'G roughness, B metallic', occlusion: 'R ambient occlusion' };
  return { output, evidence: {
    method: 'User-supplied local image, channel-preserving PNG attachment', materialIndex, slot, colorSpace: 'linear',
    channels: channels[slot], sourceDimensions, mapDimensions: sourceDimensions, previousBinding: previous || null,
    map: { textureIndex, imageIndex, originalMapSha256: hash(imageBytes), embeddedMapSha256: hash(data), bytes: data.length },
    sourceSha256: hash(bytes), sourceAtlasSha256: hash(source.bytes), candidateSha256: hash(output),
    originalBinaryPrefixSha256: hash(bin), originalBinaryPrefixBytes: bin.length,
    originalBaseColorAndGeometryPreserved: true, inferredMaterialMaps: false,
    measuredPhysicalProperties: false, atlasAlignmentRequiresReview: true
  } };
}

module.exports = { inspectPbr, derivePbr, derivePbrMapAttachment, deriveMaterialSplit, deriveRoleMaterialSplit };
