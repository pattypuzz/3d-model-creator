/** Materialize a semantic Morphiv revision from its immutable, content-addressed GLBs. */
import { createHash } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { Document, NodeIO, PropertyType } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { getBounds, mergeDocuments, unpartition } from '@gltf-transform/functions';
import { MeshoptDecoder } from 'meshoptimizer';
import semantic from './morphivSemantic.js';
import archivePrototype from './assetPrototype.js';

const require = createRequire(import.meta.url);
// The generator is part of the archived GLB bytes. Freeze the original value
// under this engine ID even when a future writer changes its default string.
// A change to recipe math, serialization or output ordering requires a new ID.
export const MATERIALIZER_ENGINE = 'morphiv-materializer-v1';
const MATERIALIZER_GENERATOR = 'glTF-Transform v4.4.0';
const MATERIALIZER_LIBRARIES = ['@gltf-transform/core', '@gltf-transform/extensions', '@gltf-transform/functions', 'meshoptimizer', 'three'];

function installedVersion(name) {
  // The packages' export maps do not expose package.json. Locate it beside
  // their actual resolved entrypoint so this also works inside Electron ASAR.
  let directory = path.dirname(require.resolve(name));
  for (let level = 0; level < 4; level++) {
    try {
      const metadata = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
      if (metadata.name === name && typeof metadata.version === 'string') return metadata.version;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    directory = path.dirname(directory);
  }
  throw new Error(`Cannot identify the installed Morphiv dependency ${name}`);
}

let engineIdentity;
export function currentMaterializerIdentity() {
  engineIdentity ??= {
    schema: 'morphiv-materializer-identity-v1', engine: MATERIALIZER_ENGINE, generator: MATERIALIZER_GENERATOR,
    libraries: Object.fromEntries(MATERIALIZER_LIBRARIES.map(name => [name, installedVersion(name)])),
    runtime: { node: process.versions.node, v8: process.versions.v8, electron: process.versions.electron ?? null, platform: process.platform, arch: process.arch },
  };
  return structuredClone(engineIdentity);
}

const DRACO = 'KHR_draco_mesh_compression';
const MESHOPT = 'EXT_meshopt_compression';
const COMPONENT_KEY = 'morphivComponentId';
const MATERIAL_KEY = 'morphivMaterialId';
// The editable preview uses Three r160's standard GLTFLoader plugins. Reject
// extensions that it cannot render faithfully (including variants, visibility,
// BasisU without KTX2 setup, and newer material models).
const supported = new Set([
  DRACO, MESHOPT, 'EXT_texture_webp', 'EXT_texture_avif', 'KHR_mesh_quantization',
  'KHR_lights_punctual', 'KHR_texture_transform', 'KHR_materials_clearcoat',
  'KHR_materials_ior', 'KHR_materials_sheen', 'KHR_materials_specular',
  'KHR_materials_transmission', 'KHR_materials_iridescence', 'KHR_materials_anisotropy',
  'KHR_materials_unlit', 'KHR_materials_volume', 'KHR_materials_emissive_strength',
]);
const MAX_DECODED_BYTES = 512 * 1024 * 1024;
const COMPONENT_BYTES = new Map([[5120, 1], [5121, 1], [5122, 2], [5123, 2], [5125, 4], [5126, 4]]);
const ELEMENT_SIZE = new Map([['SCALAR', 1], ['VEC2', 2], ['VEC3', 3], ['VEC4', 4], ['MAT2', 4], ['MAT3', 9], ['MAT4', 16]]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const bytesBuffer = bytes => {
  assert(bytes instanceof Uint8Array, 'Expected GLB bytes');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

function validInteger(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum;
}

function range(offset, length, maximum, label) {
  assert(validInteger(offset) && validInteger(length, 1) && length <= maximum && offset <= maximum - length,
    `Invalid ${label} byte range`);
}

function preflightDecodedBytes(json, binaryBytes, budget) {
  let decodedBytes = 0;
  const charge = length => {
    assert(validInteger(length, 1) && length <= budget - decodedBytes,
      'GLB exceeds the 512 MiB aggregate decoded geometry budget');
    decodedBytes += length;
  };
  const buffers = json.buffers ?? [];
  const views = json.bufferViews ?? [];
  assert(Array.isArray(buffers) && Array.isArray(views) && Array.isArray(json.accessors ?? []), 'Invalid GLB storage tables');
  for (const [index, buffer] of buffers.entries()) {
    assert(validInteger(buffer.byteLength, 1) && buffer.byteLength <= MAX_DECODED_BYTES, 'Invalid GLB buffer length');
    const fallback = buffer.extensions?.[MESHOPT]?.fallback === true;
    if (index === 0) {
      assert(!fallback && buffer.byteLength <= binaryBytes && binaryBytes - buffer.byteLength <= 3,
        'GLB physical buffer does not match its BIN chunk');
    } else {
      assert(fallback, 'Additional GLB buffers must be meshopt virtual fallbacks');
    }
  }
  for (const view of views) {
    assert(validInteger(view.buffer) && buffers[view.buffer], 'Invalid GLB bufferView buffer index');
    const buffer = buffers[view.buffer];
    range(view.byteOffset ?? 0, view.byteLength, buffer.byteLength, 'bufferView');
    if (view.byteStride !== undefined) {
      assert(validInteger(view.byteStride, 4) && view.byteStride <= 252 && view.byteStride % 4 === 0,
        'Invalid GLB bufferView stride');
    }
    const compressed = view.extensions?.[MESHOPT];
    if (!compressed) {
      assert(view.buffer === 0, 'Meshopt virtual fallback bufferView requires compressed data');
      continue;
    }
    assert(compressed.buffer === 0 && buffers[0], 'Meshopt compressed data must reference the physical BIN');
    range(compressed.byteOffset ?? 0, compressed.byteLength, buffers[0].byteLength, 'meshopt compressed data');
    assert(validInteger(compressed.count, 1) && validInteger(compressed.byteStride, 1) && compressed.byteStride <= 256,
      'Invalid meshopt decoded count or stride');
    const decodedLength = compressed.count * compressed.byteStride;
    assert(validInteger(decodedLength, 1) && decodedLength === view.byteLength &&
      (view.byteStride === undefined || view.byteStride === compressed.byteStride), 'Invalid meshopt decoded byte length');
    const filter = compressed.filter ?? 'NONE';
    const mode = compressed.mode;
    assert(['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL'].includes(filter), 'Unsupported meshopt filter');
    if (mode === 'ATTRIBUTES') {
      assert(compressed.byteStride % 4 === 0, 'Invalid meshopt attribute stride');
      assert(filter !== 'OCTAHEDRAL' || [4, 8].includes(compressed.byteStride), 'Invalid meshopt octahedral stride');
      assert(filter !== 'QUATERNION' || compressed.byteStride === 8, 'Invalid meshopt quaternion stride');
    } else {
      assert(['INDICES', 'TRIANGLES'].includes(mode) && [2, 4].includes(compressed.byteStride) && filter === 'NONE' &&
        (mode !== 'TRIANGLES' || compressed.count % 3 === 0), 'Invalid meshopt index mode or stride');
    }
    charge(decodedLength);
  }
  function accessorRange(index, offset, count, elementBytes, componentBytes, label) {
    const view = views[index];
    assert(validInteger(index) && view, `Invalid ${label} bufferView index`);
    const stride = view.byteStride ?? elementBytes;
    assert(stride >= elementBytes && stride % componentBytes === 0 && validInteger(offset) &&
      offset % componentBytes === 0 && ((view.byteOffset ?? 0) + offset) % componentBytes === 0,
    `Invalid ${label} alignment or stride`);
    range(offset, (count - 1) * stride + elementBytes, view.byteLength, label);
  }
  for (const accessor of json.accessors ?? []) {
    const elements = ELEMENT_SIZE.get(accessor.type);
    const componentBytes = COMPONENT_BYTES.get(accessor.componentType);
    assert(elements && componentBytes && validInteger(accessor.count, 1), 'Invalid GLB accessor count, type, or component size');
    // glTF pads short matrix columns. This reader cannot preserve those
    // layouts correctly, so fail before allocating or silently corrupting them.
    assert(!(accessor.type === 'MAT2' && componentBytes === 1) &&
      !(accessor.type === 'MAT3' && componentBytes < 4), 'Unsupported padded matrix accessor');
    const elementBytes = elements * componentBytes;
    charge(accessor.count * elementBytes);
    if (accessor.bufferView !== undefined) accessorRange(accessor.bufferView, accessor.byteOffset ?? 0,
      accessor.count, elementBytes, componentBytes, 'accessor');
    else assert(accessor.byteOffset === undefined || accessor.byteOffset === 0, 'Accessor without a bufferView cannot have a byte offset');
    const sparse = accessor.sparse;
    if (sparse) {
      const sparseIndexBytes = COMPONENT_BYTES.get(sparse.indices?.componentType);
      assert(validInteger(sparse.count, 1) && sparse.count <= accessor.count && sparseIndexBytes &&
        [5121, 5123, 5125].includes(sparse.indices.componentType) && sparse.values, 'Invalid sparse accessor');
      // The sparse index and value arrays are additional decoder allocations.
      charge(sparse.count * (sparseIndexBytes + elementBytes));
      for (const [definition, width, size] of [[sparse.indices, sparseIndexBytes, sparseIndexBytes],
        [sparse.values, elementBytes, componentBytes]]) {
        assert((accessor.byteOffset ?? 0) === 0 || definition.byteOffset !== undefined,
          'Sparse accessor requires explicit sparse offsets when its base has an offset');
        assert(views[definition.bufferView]?.byteStride === undefined, 'Sparse accessor bufferViews cannot be interleaved');
        accessorRange(definition.bufferView, definition.byteOffset ?? 0, sparse.count, width, size, 'sparse accessor');
      }
    }
  }
  for (const image of json.images ?? []) {
    assert(validInteger(image.bufferView) && views[image.bufferView], 'Invalid image bufferView');
  }
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      const compressed = primitive.extensions?.[DRACO];
      if (compressed) assert(validInteger(compressed.bufferView) && views[compressed.bufferView], 'Invalid Draco bufferView');
    }
  }
  return decodedBytes;
}

function validateGlb(bytes, budget) {
  assert(bytes.length >= 20 && bytes.readUInt32LE(0) === 0x46546c67 &&
    bytes.readUInt32LE(4) === 2 && bytes.readUInt32LE(8) === bytes.length, 'Invalid GLB 2.0 header');
  const end = 20 + bytes.readUInt32LE(12);
  assert(end <= bytes.length && end % 4 === 0 && bytes.readUInt32LE(16) === 0x4e4f534a,
    'Invalid GLB JSON chunk');
  if (end < bytes.length) {
    assert(end + 8 <= bytes.length && bytes.readUInt32LE(end + 4) === 0x004e4942 &&
      end + 8 + bytes.readUInt32LE(end) === bytes.length, 'Unsupported or invalid GLB binary chunks');
  }
  const json = JSON.parse(bytes.toString('utf8', 20, end));
  assert(json.asset?.version === '2.0', 'Only glTF 2.0 is supported');
  for (const resource of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    assert(!Object.hasOwn(resource, 'uri'), 'Only embedded GLB resources are supported');
  }
  for (const image of json.images ?? []) assert(Number.isInteger(image.bufferView), 'GLB image must be embedded');
  const names = new Set([...(json.extensionsUsed ?? []), ...(json.extensionsRequired ?? [])]);
  // Inspect extension containers as well as the declaration lists. Extras are
  // opaque application data and may legitimately contain any keys or URLs.
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'extras') continue;
      if (key === 'extensions' && child && typeof child === 'object') {
        for (const name of Object.keys(child)) names.add(name);
      } else visit(child);
    }
  }
  visit(json);
  for (const name of names) assert(supported.has(name), `Unsupported glTF extension ${name}`);
  assert((json.scenes ?? []).length === 1, 'Morphiv requires one scene per source GLB; alternate scenes cannot be merged safely');
  // glTF nodes must be a forest: one parent per node, no shared roots, no cycles.
  // Check before handing references to the parser, which establishes graph edges.
  const nodes = json.nodes ?? [];
  const pending = [...(json.scenes[0].nodes ?? [])];
  const seen = new Set();
  while (pending.length) {
    const index = pending.pop();
    assert(Number.isInteger(index) && nodes[index] && !seen.has(index), 'Invalid or cyclic source node hierarchy');
    seen.add(index);
    for (const child of nodes[index].children ?? []) pending.push(child);
  }
  assert(seen.size === nodes.length, 'Source contains orphaned nodes outside its scene');
  const binaryBytes = end < bytes.length ? bytes.readUInt32LE(end) : 0;
  return { json, names, decodedBytes: preflightDecodedBytes(json, binaryBytes, budget) };
}

let dracoPromise;
function bundledDraco() {
  // Three's pinned decoder bundles a local trusted worker wrapper and WASM.
  dracoPromise ??= (async () => {
    const wrapper = require.resolve('three/addons/libs/draco/gltf/draco_wasm_wrapper.js');
    const wasm = require.resolve('three/addons/libs/draco/gltf/draco_decoder.wasm');
    const module = { exports: {} };
    const script = await fs.readFile(wrapper, 'utf8');
    new Function('require', 'module', 'exports', '__filename', '__dirname', script)(
      require, module, module.exports, wrapper, path.dirname(wrapper));
    assert(typeof module.exports === 'function', 'Bundled Draco decoder is unavailable');
    return module.exports({ wasmBinary: await fs.readFile(wasm) });
  })();
  return dracoPromise;
}

function validateGeometry(document) {
  const root = document.getRoot();
  const validated = new Set();
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      assert(primitive.getAttribute('POSITION'), 'Geometry is missing POSITION');
      const position = primitive.getAttribute('POSITION');
      assert(position.getType() === 'VEC3' && position.getCount() > 0, 'Invalid POSITION accessor');
      for (const attribute of primitive.listAttributes()) {
        assert(attribute.getCount() === position.getCount(), 'Mismatched vertex attribute count');
        if (!validated.has(attribute)) {
          assert(attribute.getArray()?.every(Number.isFinite), 'Invalid vertex attribute data');
          validated.add(attribute);
        }
      }
      const indices = primitive.getIndices();
      if (indices) assert(indices.getArray()?.every(i => Number.isInteger(i) && i >= 0 && i < position.getCount()),
        'Primitive has an out-of-range vertex index');
    }
  }
}

async function readSource(input, budget = MAX_DECODED_BYTES, archivePreflight = false) {
  const bytes = bytesBuffer(input);
  const { json, names, decodedBytes } = validateGlb(bytes, budget);
  if (archivePreflight) archivePrototype.validateArchiveGlb(bytes);
  await MeshoptDecoder.ready;
  const dependencies = { 'meshopt.decoder': MeshoptDecoder };
  if (names.has(DRACO)) dependencies['draco3d.decoder'] = await bundledDraco();
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies(dependencies);
  const document = await io.readBinary(bytes);
  const root = document.getRoot();
  // Decoding is lossless with respect to the source GLB's stored vertices. Output
  // is standard GLB with no compression encoder dependency or second lossy pass.
  for (const extension of root.listExtensionsUsed()) {
    if (extension.extensionName === DRACO || extension.extensionName === MESHOPT) extension.dispose();
  }
  const scene = root.listScenes()[0];
  const nodes = root.listNodes();
  const materials = root.listMaterials();
  const animations = root.listAnimations();
  assert(nodes.length === (json.nodes ?? []).length && materials.length === (json.materials ?? []).length &&
    animations.length === (json.animations ?? []).length, 'Source node, material or animation identity could not be preserved');
  const reachable = new Set();
  scene.traverse(node => reachable.add(node));
  assert(nodes.every(node => reachable.has(node)), 'Source contains orphaned nodes outside its scene');
  for (const property of [...nodes, ...materials]) {
    const extras = property.getExtras();
    assert(extras && typeof extras === 'object' && !Array.isArray(extras), 'Node and material extras must be objects to preserve their data');
    assert(!Object.hasOwn(extras, COMPONENT_KEY) && !Object.hasOwn(extras, MATERIAL_KEY),
      'Source contains reserved Morphiv identity extras');
  }
  validateGeometry(document);
  const sourceBounds = bounds(scene);
  return { document, scene, nodes, materials, animations, decodedBytes, sourceBounds, declaredMetadata: readDeclaredMetadata(json) };
}

// These fields are advisory statements embedded in the exact source GLB.
// They are deliberately distinct from catalog facts, verified source inventory,
// measured model bounds and operation instructions.
function readDeclaredMetadata(json) {
  const text = value => typeof value === 'string' && value.length <= 512 && value.trim()
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : undefined;
  const extra = json.asset?.extras;
  const recipe = json.extras?.recipe;
  const metadata = {};
  for (const key of ['botanicalTarget', 'scientificAge', 'nativeTranslucency']) {
    const value = text(extra?.[key]);
    if (value) metadata[key] = value;
  }
  const name = text(recipe?.name);
  if (name) metadata.recipeName = name;
  const dimensions = recipe?.dimensionsMeters;
  if (Array.isArray(dimensions) && dimensions.length === 3 && dimensions.every(value => Number.isFinite(value) && value > 0)) {
    metadata.declaredDimensionsMeters = dimensions.slice();
  }
  const parts = recipe?.semanticParts;
  if (Array.isArray(parts) && parts.length <= 32 && parts.every(part => text(part))) {
    metadata.declaredParts = parts.map(text);
  }
  return Object.keys(metadata).length ? metadata : null;
}

function safeLabel(value, fallback) {
  return (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 512).trim() : '') || fallback;
}
function modelName(property, fallback) { return safeLabel(property.getName(), fallback); }
const rootId = source => `${source.id}:root`;
const nodeId = (source, index) => `${source.id}:n${index}`;
const materialId = (source, index) => `${source.id}:m${index}`;
const animationId = (source, index) => `${source.id}:a${index}`;
const componentName = (node, index) => modelName(node, `Node ${index + 1}`);
const materialName = (material, index) => modelName(material, `Material ${index + 1}`);

function animationTimes(input) {
  const times = input?.getArray();
  assert(input?.getType() === 'SCALAR' && times instanceof Float32Array && !input.getNormalized() && times.length > 0 &&
    times.every((time, i) => Number.isFinite(time) && time >= 0 && (i === 0 || time > times[i - 1])),
  'Animation input must contain strictly increasing, nonnegative Float32 timestamps');
  return times;
}

function describeAnimation(animation, id, index, targetId, timelines) {
  const channels = [];
  let durationSeconds = 0;
  for (const channel of animation.listChannels()) {
    const sampler = channel.getSampler();
    const input = sampler?.getInput();
    if (!timelines.has(input)) timelines.set(input, animationTimes(input));
    const times = timelines.get(input);
    const target = targetId(channel.getTargetNode());
    const path = channel.getTargetPath();
    const interpolation = sampler.getInterpolation();
    assert(target && ['translation', 'rotation', 'scale', 'weights'].includes(path) &&
      ['LINEAR', 'STEP', 'CUBICSPLINE'].includes(interpolation), 'Unsupported animation channel target or interpolation');
    const endSeconds = times[times.length - 1] || 0; // Canonical JSON represents negative zero as zero.
    durationSeconds = Math.max(durationSeconds, endSeconds);
    channels.push({ target, path, interpolation, keyframes: times.length, startSeconds: times[0] || 0, endSeconds });
  }
  return { id, index, name: modelName(animation, `Animation ${index + 1}`), durationSeconds, channels };
}

function inventory(source, nodes, materials, animations) {
  const indices = new Map(nodes.map((node, index) => [node, index]));
  const components = [{ id: rootId(source), name: source.name, parentId: null, nodeIndex: null, mesh: false }];
  for (const [index, node] of nodes.entries()) {
    const parent = node.getParentNode();
    components.push({ id: nodeId(source, index), name: componentName(node, index),
      parentId: parent ? nodeId(source, indices.get(parent)) : rootId(source), nodeIndex: index, mesh: Boolean(node.getMesh()) });
  }
  const result = { components, materials: materials.map((material, index) => ({
    id: materialId(source, index), index, name: materialName(material, index)
  })) };
  if (animations.length) {
    const timelines = new Map();
    result.animations = animations.map((animation, index) => describeAnimation(animation, animationId(source, index), index,
      node => indices.has(node) ? nodeId(source, indices.get(node)) : null, timelines));
  }
  return result;
}

export async function inspectSourceAndBounds(input, { id, name, provenance }) {
  const bytes = bytesBuffer(input);
  const source = { id, sha256: sha256(bytes), name: safeLabel(name, 'Source model'), provenance };
  const { nodes, materials, animations, sourceBounds } = await readSource(bytes, MAX_DECODED_BYTES, true);
  return { source: { ...source, ...inventory(source, nodes, materials, animations) }, sourceBounds };
}

export async function inspectSource(input, metadata) {
  return (await inspectSourceAndBounds(input, metadata)).source;
}

// Old archives retain their original revision and master until an explicitly
// requested animation edit needs stable clip IDs. Reinspect only those sources.
export async function prepareAnimationInventory(doc, operations, loadSource) {
  const requested = new Set(operations.filter(operation => ['rename', 'set-animation-duration'].includes(operation?.kind) &&
    typeof operation.target === 'string' && /:a\d+$/.test(operation.target)).map(operation => operation.target.split(':')[0]));
  let next = doc;
  for (const source of doc.sources) {
    if (!requested.has(source.id) || Object.hasOwn(source, 'animations')) continue;
    const inspected = await inspectSource(await loadSource(source), source);
    assert(inspected.sha256 === source.sha256, `Source hash mismatch for ${source.id}`);
    if (inspected.animations) next = semantic.attachAnimationInventory(next, source.id, inspected.animations, next.revision);
  }
  return next;
}

function bounds(node) {
  const { min, max } = getBounds(node);
  const size = max.map((value, i) => value - min[i]);
  assert([...min, ...max, ...size].every(Number.isFinite), 'Model has no finite drawable geometry');
  return { min, max, size };
}

function localGeometryStats(mesh) {
  if (!mesh) return { localBounds: null, triangleCount: 0 };
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let triangleCount = 0;
  const point = [0, 0, 0];
  for (const primitive of mesh.listPrimitives()) {
    const position = primitive.getAttribute('POSITION');
    const indices = primitive.getIndices();
    const count = indices?.getCount() ?? position.getCount();
    for (let i = 0; i < count; i++) {
      position.getElement(indices ? indices.getScalar(i) : i, point);
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis], point[axis]);
        max[axis] = Math.max(max[axis], point[axis]);
      }
    }
    if (primitive.getMode() === 4) triangleCount += Math.floor(count / 3);
    if ([5, 6].includes(primitive.getMode())) triangleCount += Math.max(0, count - 2);
  }
  const size = max.map((value, axis) => value - min[axis]);
  assert([...min, ...max, ...size].every(Number.isFinite), 'Mesh has no finite drawable geometry');
  return { localBounds: { min, max, size }, triangleCount };
}

function materialTextureChannels(material) {
  const clearcoat = material.getExtension('KHR_materials_clearcoat');
  const sheen = material.getExtension('KHR_materials_sheen');
  const specular = material.getExtension('KHR_materials_specular');
  const iridescence = material.getExtension('KHR_materials_iridescence');
  return [
    ['baseColor', material.getBaseColorTexture()], ['metallicRoughness', material.getMetallicRoughnessTexture()],
    ['normal', material.getNormalTexture()], ['occlusion', material.getOcclusionTexture()], ['emissive', material.getEmissiveTexture()],
    ['clearcoat', clearcoat?.getClearcoatTexture()], ['clearcoatRoughness', clearcoat?.getClearcoatRoughnessTexture()],
    ['clearcoatNormal', clearcoat?.getClearcoatNormalTexture()], ['sheenColor', sheen?.getSheenColorTexture()],
    ['sheenRoughness', sheen?.getSheenRoughnessTexture()], ['specular', specular?.getSpecularTexture()],
    ['specularColor', specular?.getSpecularColorTexture()], ['iridescence', iridescence?.getIridescenceTexture()],
    ['iridescenceThickness', iridescence?.getIridescenceThicknessTexture()],
    ['transmission', material.getExtension('KHR_materials_transmission')?.getTransmissionTexture()],
    ['thickness', material.getExtension('KHR_materials_volume')?.getThicknessTexture()],
    ['anisotropy', material.getExtension('KHR_materials_anisotropy')?.getAnisotropyTexture()]
  ].filter(([, texture]) => texture).map(([channel]) => channel);
}

function tag(property, key, id) {
  property.setExtras({ ...property.getExtras(), [key]: id });
  return property;
}

function animatedNodes(document) {
  return new Set(document.getRoot().listAnimations().flatMap(animation =>
    animation.listChannels().map(channel => channel.getTargetNode())));
}

function hasAnimatedAncestor(node, animated) {
  for (let current = node; current; current = current.getParentNode()) {
    if (animated.has(current)) return true;
  }
  return false;
}

function hasDeformedMesh(node) {
  const mesh = node.getMesh();
  return Boolean(node.getSkin() || mesh?.listPrimitives().some(primitive => primitive.listTargets().length));
}

function ensureStaticGeometry(node, animated) {
  assert(node.getMesh(), 'Geometry edit requires a mesh component');
  assert(!hasAnimatedAncestor(node, animated) && !hasDeformedMesh(node),
    'Geometry edits on animated, skinned, or morph-target meshes are unsupported');
  for (const primitive of node.getMesh().listPrimitives()) {
    assert(primitive.getMode() === 4, 'Geometry edits require triangle primitives');
  }
}

function detachUnused(property) {
  if (property.listParents().every(parent => parent.propertyType === PropertyType.ROOT)) property.dispose();
}

function isolateMesh(node) {
  const base = node.getMesh();
  const mesh = base.clone();
  for (const primitive of base.listPrimitives()) mesh.removePrimitive(primitive).addPrimitive(primitive.clone());
  node.setMesh(mesh);
  if (base.listParents().every(parent => parent.propertyType === PropertyType.ROOT)) {
    const oldPrimitives = base.listPrimitives();
    base.dispose();
    for (const primitive of oldPrimitives) detachUnused(primitive);
  }
  return mesh;
}

function replaceAttribute(primitive, semantic, values) {
  const old = primitive.getAttribute(semantic);
  const replacement = old.clone().setSparse(false).setNormalized(false).setArray(values);
  primitive.setAttribute(semantic, replacement);
  detachUnused(old);
}

function unit(vector) {
  const length = Math.hypot(...vector);
  assert(Number.isFinite(length) && length > 1e-12, 'Geometry deformation produced a degenerate normal or tangent');
  return vector.map(value => value / length);
}
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

// A deformation returns its position and the Jacobian's action on a vector.
// Normals use the inverse transpose and tangents use the forward differential,
// preserving explicit hard edges and UV handedness without smoothing seams.
function bendMapper(mesh, { axis, amount }) {
  const { localBounds } = localGeometryStats(mesh);
  const min = localBounds.min[1];
  const height = localBounds.size[1];
  assert(height > 1e-9, 'Cannot bend a mesh with zero local height');
  const component = axis === 'x' ? 0 : 2;
  return position => {
    const t = (position[1] - min) / height;
    const slope = 2 * amount * t / height;
    const result = position.slice();
    result[component] += amount * t * t;
    return {
      position: result,
      normal: vector => {
        const result = vector.slice();
        result[1] -= slope * vector[component];
        return result;
      },
      tangent: vector => {
        const result = vector.slice();
        result[component] += slope * vector[1];
        return result;
      },
    };
  };
}

function sculptMapper({ center, radius, strength }) {
  const ratio = strength / radius;
  assert(ratio > -0.999999 && ratio < 2.999999, 'Sculpt strength would fold or collapse local geometry');
  return position => {
    const delta = position.map((value, index) => value - center[index]);
    const distance = Math.hypot(...delta);
    if (distance >= radius) return { position, normal: vector => vector, tangent: vector => vector };
    const t = distance / radius;
    const factor = 1 + ratio * (1 - t) ** 2;
    const radial = factor - 2 * ratio * t * (1 - t);
    assert(factor > 1e-6 && radial > 1e-6, 'Sculpt strength would fold or collapse local geometry');
    const direction = distance > 1e-12 ? delta.map(value => value / distance) : [0, 0, 0];
    return {
      position: center.map((value, index) => value + factor * delta[index]),
      normal: vector => vector.map((value, index) => value / factor +
        (1 / radial - 1 / factor) * dot(direction, vector) * direction[index]),
      tangent: vector => vector.map((value, index) => factor * value +
        (radial - factor) * dot(direction, vector) * direction[index]),
    };
  };
}

function deform(mesh, mapper) {
  for (const primitive of mesh.listPrimitives()) {
    const position = primitive.getAttribute('POSITION');
    const normal = primitive.getAttribute('NORMAL');
    const tangent = primitive.getAttribute('TANGENT');
    assert(!tangent || normal, 'Cannot preserve tangents without normals');
    const positions = new Float32Array(position.getCount() * 3);
    const normals = normal && new Float32Array(normal.getCount() * 3);
    const tangents = tangent && new Float32Array(tangent.getCount() * 4);
    for (let i = 0; i < position.getCount(); i++) {
      const mapping = mapper(position.getElement(i, [0, 0, 0]));
      positions.set(mapping.position, i * 3);
      if (normal) {
        const n = unit(mapping.normal(normal.getElement(i, [0, 0, 0])));
        normals.set(n, i * 3);
        if (tangent) {
          const original = tangent.getElement(i, [0, 0, 0, 0]);
          const transformed = mapping.tangent(original.slice(0, 3));
          const projection = dot(transformed, n);
          const orthogonal = unit(transformed.map((value, index) => value - projection * n[index]));
          tangents.set([...orthogonal, original[3]], i * 4);
        }
      }
    }
    replaceAttribute(primitive, 'POSITION', positions);
    if (normal) replaceAttribute(primitive, 'NORMAL', normals);
    if (tangent) replaceAttribute(primitive, 'TANGENT', tangents);
  }
}

function transformUvs(mesh, { offset, scale }) {
  let edited = false;
  for (const primitive of mesh.listPrimitives()) {
    for (const semantic of primitive.listSemantics().filter(name => /^TEXCOORD_\d+$/.test(name))) {
      const accessor = primitive.getAttribute(semantic);
      const values = new Float32Array(accessor.getCount() * 2);
      for (let i = 0; i < accessor.getCount(); i++) {
        const uv = accessor.getElement(i, [0, 0]);
        values.set(uv.map((value, j) => value * scale[j] + offset[j]), i * 2);
      }
      replaceAttribute(primitive, semantic, values);
      edited = true;
    }
    const tangent = primitive.getAttribute('TANGENT');
    if (tangent && (scale[0] < 0 || scale[1] < 0)) {
      const values = new Float32Array(tangent.getCount() * 4);
      for (let i = 0; i < tangent.getCount(); i++) {
        const [x, y, z, w] = tangent.getElement(i, [0, 0, 0, 0]);
        const sign = Math.sign(scale[0]);
        values.set([x * sign, y * sign, z * sign, w * sign * Math.sign(scale[1])], i * 4);
      }
      replaceAttribute(primitive, 'TANGENT', values);
    }
  }
  assert(edited, 'Mesh has no UV coordinates to edit');
}

function animationOutputWidth(channel, sampler, times) {
  const path = channel.getTargetPath();
  const output = sampler.getOutput();
  const data = output?.getArray();
  const cubic = sampler.getInterpolation() === 'CUBICSPLINE';
  const type = path === 'weights' ? 'SCALAR' : path === 'rotation' ? 'VEC4' : 'VEC3';
  let width = path === 'rotation' ? 4 : 3;
  if (path === 'weights') {
    const primitives = channel.getTargetNode()?.getMesh()?.listPrimitives() ?? [];
    width = primitives[0]?.listTargets().length ?? 0;
    assert(width > 0 && primitives.every(primitive => primitive.listTargets().length === width), 'Invalid animated morph target count');
  }
  assert(output?.getType() === type && data?.length === width * times.length * (cubic ? 3 : 1) && data.every(Number.isFinite),
    'Invalid animation output shape');
  assert(!cubic || (times.length >= 2 && data instanceof Float32Array && !output.getNormalized()),
    'Retiming cubic spline animation requires Float32 values and tangents');
  return width;
}

function setAnimationDuration(animation, seconds) {
  assert(Number.isFinite(seconds) && seconds >= 1e-6 && seconds <= 100000, 'Invalid animation duration');
  const samplers = new Map();
  const timelines = new Map();
  let duration = 0;
  for (const channel of animation.listChannels()) {
    const sampler = channel.getSampler();
    const input = sampler.getInput();
    if (!timelines.has(input)) timelines.set(input, animationTimes(input));
    const times = timelines.get(input);
    const width = animationOutputWidth(channel, sampler, times);
    assert(!samplers.has(sampler) || samplers.get(sampler) === width, 'Animation sampler has incompatible target widths');
    samplers.set(sampler, width);
    duration = Math.max(duration, times[times.length - 1]);
  }
  assert(duration > 0, 'Cannot retime a zero-duration animation');
  assert(animation.listSamplers().every(sampler => samplers.has(sampler)), 'Cannot retime an animation with unused samplers');
  const target = Math.fround(seconds);
  if (target === duration) return;
  const factor = target / duration;
  // The glTF Hermite equation multiplies tangents by the segment's duration
  // (Appendix C.5). Compensate using each represented Float32 segment length,
  // including any rounding that occurs when the timestamps are rescaled.
  const inputs = new Map();
  const outputs = new Map();
  const originalAccessors = new Set();
  let allocated = 0;
  function replace(accessor, values) {
    originalAccessors.add(accessor);
    return accessor.clone().setSparse(false).setArray(values);
  }
  function charge(array) {
    allocated += array.byteLength;
    assert(allocated <= MAX_DECODED_BYTES, 'Retiming exceeds the decoded animation budget');
  }
  for (const [sampler, width] of samplers) {
    const input = sampler.getInput();
    if (!inputs.has(input)) {
      const original = timelines.get(input);
      charge(original);
      const values = Float32Array.from(original, time => time * factor);
      assert(values.every((time, i) => Number.isFinite(time) && (original[i] === 0 || time > 0) &&
        (i === 0 || time > values[i - 1])), 'Retimed keyframes exceed Float32 timestamp precision');
      inputs.set(input, replace(input, values));
    }
    sampler.setInput(inputs.get(input));
    if (sampler.getInterpolation() !== 'CUBICSPLINE') continue;
    const output = sampler.getOutput();
    if (!outputs.has(output)) outputs.set(output, new Map());
    const outputTimelines = outputs.get(output);
    if (!outputTimelines.has(input)) outputTimelines.set(input, new Map());
    const layouts = outputTimelines.get(input);
    if (!layouts.has(width)) {
      const original = output.getArray();
      charge(original);
      const values = new Float32Array(original);
      const oldTimes = timelines.get(input);
      const newTimes = inputs.get(input).getArray();
      for (let i = 0; i < values.length; i++) {
        const key = Math.floor(i / (3 * width));
        const slot = Math.floor(i / width) % 3;
        if (slot === 1) continue; // The keyframe value is unchanged.
        const segment = slot === 0 ? key - 1 : key;
        if (segment < 0 || segment >= oldTimes.length - 1) continue; // Unused endpoint tangents.
        const ratio = (oldTimes[segment + 1] - oldTimes[segment]) / (newTimes[segment + 1] - newTimes[segment]);
        values[i] = original[i] * ratio;
        assert(Number.isFinite(values[i]) && (original[i] === 0 || values[i] !== 0), 'Retimed spline tangents exceed Float32 precision');
      }
      layouts.set(width, replace(output, values));
    }
    sampler.setOutput(layouts.get(width));
  }
  for (const accessor of originalAccessors) detachUnused(accessor);
}

function applyOperation(operation, components, materials, animations, animated) {
  const { kind, target } = operation;
  if (kind === 'group' || kind === 'ungroup' || kind === 'remove-source') return;
  if (kind === 'rename') {
    const property = components.get(target) ?? materials.get(target) ?? animations.get(target)?.animation;
    assert(property, `Unknown rename target ${target}`);
    property.setName(operation.name);
    return;
  }
  if (kind === 'set-animation-duration') {
    const clip = animations.get(target)?.animation;
    assert(clip, `Unknown animation ${target}`);
    setAnimationDuration(clip, operation.seconds);
    return;
  }
  if (kind === 'material') {
    const material = materials.get(target);
    assert(material, `Unknown material ${target}`);
    assert(!material.getExtension('KHR_materials_pbrSpecularGlossiness'),
      'Metallic-roughness edits require a metallic-roughness material');
    assert(!material.getExtension('KHR_materials_unlit') || (operation.roughness === undefined && operation.metallic === undefined),
      'Roughness and metallic edits require a lit material');
    if (operation.color !== undefined) material.setBaseColorFactor(operation.color);
    if (operation.roughness !== undefined) material.setRoughnessFactor(operation.roughness);
    if (operation.metallic !== undefined) material.setMetallicFactor(operation.metallic);
    return;
  }
  const node = components.get(target);
  assert(node, `Unknown component ${target}`);
  if (kind === 'set-transform') {
    assert(!animated.has(node), 'Cannot overwrite a node transform controlled by animation');
    if (operation.translation !== undefined) node.setTranslation(operation.translation);
    if (operation.rotation !== undefined) node.setRotation(operation.rotation);
    if (operation.scale !== undefined) node.setScale(operation.scale);
    return;
  }
  if (kind === 'set-height') {
    assert(target.endsWith(':root'), 'Height edit requires a source root');
    node.traverse(child => assert(!animated.has(child) && !hasDeformedMesh(child),
      'Height edit requires static, unskinned geometry without morph targets'));
    const before = bounds(node);
    assert(before.size[1] > 1e-9, 'Cannot set height of zero-height geometry');
    const factor = operation.meters / before.size[1];
    node.setScale(node.getScale().map(value => value * factor));
    const after = bounds(node);
    const translation = node.getTranslation().slice();
    translation[1] -= after.min[1];
    node.setTranslation(translation);
    return;
  }
  ensureStaticGeometry(node, animated);
  const mesh = isolateMesh(node);
  if (kind === 'bend') deform(mesh, bendMapper(mesh, operation));
  else if (kind === 'sculpt') deform(mesh, sculptMapper(operation));
  else if (kind === 'uv-transform') transformUvs(mesh, operation);
  else throw new Error(`Unsupported Morphiv operation ${kind}`);
}

export async function materializeDocument(doc, loadSource) {
  assert(doc.schema === 'morphiv-semantic-v1', 'Unsupported Morphiv semantic schema');
  const document = new Document();
  document.getRoot().getAsset().generator = MATERIALIZER_GENERATOR;
  const scene = document.createScene('Morphiv');
  document.getRoot().setDefaultScene(scene);
  const components = new Map(), materials = new Map(), animations = new Map();
  const warnings = [];
  const sourceDeclarations = [];
  const removed = new Set(doc.operations.filter(op => op.kind === 'remove-source').map(op => op.target.slice(0, -4)));
  let decodedBudget = MAX_DECODED_BYTES;
  for (const source of doc.sources) {
    const bytes = bytesBuffer(await loadSource(source));
    assert(sha256(bytes) === source.sha256, `Source hash mismatch for ${source.id}`);
    const parsed = await readSource(bytes, decodedBudget);
    decodedBudget -= parsed.decodedBytes;
    if (parsed.declaredMetadata) sourceDeclarations.push({
      sourceId: source.id, sourceSha256: source.sha256, status: 'unverified-source-declaration',
      active: !removed.has(`${source.id}:`), ...parsed.declaredMetadata
    });
    const expected = inventory(source, parsed.nodes, parsed.materials, parsed.animations);
    // Bind IDs to source ordering before merging into a combined document.
    const storedComponents = new Map(source.components.map(component => [component.id, component]));
    const storedMaterials = new Map(source.materials.map(material => [material.id, material]));
    assert(expected.components.length === source.components.length && expected.components.every(component => {
      const existing = storedComponents.get(component.id);
      return existing?.nodeIndex === component.nodeIndex && existing.parentId === component.parentId && existing.mesh === component.mesh;
    }), `Component inventory mismatch for ${source.id}`);
    assert(expected.materials.length === source.materials.length && expected.materials.every(material =>
      storedMaterials.get(material.id)?.index === material.index), `Material inventory mismatch for ${source.id}`);
    // Legacy sources may omit animation inventory. If supplied, every clip and
    // channel binding must agree with the content-addressed GLB.
    assert(!Object.hasOwn(source, 'animations') || isDeepStrictEqual(expected.animations, source.animations),
      `Animation inventory mismatch for ${source.id}`);
    // Removed objects remain source-bound in the editable document for undo
    // and provenance, but they contribute no geometry or materials to delivery.
    if (removed.has(`${source.id}:`)) continue;
    const map = mergeDocuments(document, parsed.document);
    const mergedScene = map.get(parsed.scene);
    const wrapper = tag(document.createNode(source.name), COMPONENT_KEY, rootId(source));
    wrapper.setExtras({ ...wrapper.getExtras(), morphivSourceMetadata: {
      asset: parsed.document.getRoot().getAsset(), rootExtras: parsed.document.getRoot().getExtras(),
      sceneName: parsed.scene.getName(), sceneExtras: parsed.scene.getExtras(),
    } });
    components.set(rootId(source), wrapper);
    for (const [index, original] of parsed.nodes.entries()) {
      const node = map.get(original);
      node.setName(componentName(node, index));
      components.set(nodeId(source, index), tag(node, COMPONENT_KEY, nodeId(source, index)));
    }
    for (const [index, original] of parsed.materials.entries()) {
      const material = map.get(original);
      material.setName(materialName(material, index));
      materials.set(materialId(source, index), tag(material, MATERIAL_KEY, materialId(source, index)));
    }
    for (const [index, original] of parsed.animations.entries()) {
      animations.set(animationId(source, index), { animation: map.get(original), index });
    }
    for (const child of mergedScene.listChildren()) {
      mergedScene.removeChild(child);
      wrapper.addChild(child);
    }
    mergedScene.dispose();
    scene.addChild(wrapper);
  }
  const animated = animatedNodes(document);
  if (animated.size || [...components.values()].some(hasDeformedMesh)) {
    warnings.push('Bounds use base geometry; animated and deformed poses can extend beyond them.');
  }
  for (const operation of doc.operations) {
    if (operation.target && removed.has(operation.target.split(':')[0] + ':')) continue;
    applyOperation(operation, components, materials, animations, animated);
  }
  const materializer = currentMaterializerIdentity();
  if (!components.size) return { bytes: null, bounds: null, components: [], materials: [], animations: [], warnings, sourceDeclarations,
    materializer, semanticRevision: doc.revision };
  validateGeometry(document);
  const resultBounds = bounds(scene);
  // A GLB has one physical buffer, even when its sources had separate buffers.
  await document.transform(unpartition());
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const bytes = Buffer.from(await io.writeBinary(document));
  const statsByMesh = new Map();
  const componentIds = new Map([...components].map(([id, node]) => [node, id]));
  const timelines = new Map();
  return { bytes, bounds: resultBounds, warnings, sourceDeclarations, materializer, semanticRevision: doc.revision,
    components: [...components.entries()].map(([id, node]) => {
      const mesh = node.getMesh();
      if (!statsByMesh.has(mesh)) statsByMesh.set(mesh, localGeometryStats(mesh));
      const worldMatrix = node.getWorldMatrix();
      const worldAxisScale = [0, 4, 8].map(offset => Math.hypot(worldMatrix[offset], worldMatrix[offset + 1], worldMatrix[offset + 2]));
      return { id, name: node.getName(), translation: node.getTranslation().slice(),
        rotation: node.getRotation().slice(), scale: node.getScale().slice(), worldAxisScale,
        mesh: Boolean(mesh), ...statsByMesh.get(mesh) };
    }),
    materials: [...materials.entries()].map(([id, material]) => ({ id, name: material.getName(),
      color: material.getBaseColorFactor().slice(), roughness: material.getRoughnessFactor(), metallic: material.getMetallicFactor(),
      textureChannels: materialTextureChannels(material) })),
    animations: [...animations.entries()].map(([id, { animation, index }]) => describeAnimation(animation, id, index,
      node => componentIds.get(node), timelines)),
  };
}
