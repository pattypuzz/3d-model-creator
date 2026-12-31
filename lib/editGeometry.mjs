/** Research-only compiler for matched, independently hideable geometry derivatives. */
import { createHash } from 'node:crypto';
import { NodeIO, PropertyType } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { cloneDocument, compactPrimitive, weldPrimitive } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptSimplifier } from 'meshoptimizer';

const DEFAULT_PROFILES = [
  { id: 'moderate', ratio: 0.25, error: 0.003, lockBorder: false },
  { id: 'aggressive', ratio: 0.1, error: 0.01, lockBorder: false },
];
const LIMITATIONS = [
  'Control IDs identify one source revision and node occurrence, not semantic botanical parts or edited revisions.',
  'Exact-position, shared-edge connectivity can join coincident surfaces; disconnected components in a spatial bucket edit together.',
  'The reference retains source triangles and vertex attributes, but changes static mesh draw-call layout and vertex indexing.',
  'Candidate triangles are approximate. Meshoptimizer error uses local extents and weighted attributes, not an image, world-space, animation or edit-response bound.',
  'Control identity permits hide and rigid transforms only; no candidate face correspondence or arbitrary deformation is certified.',
  'The total control budget is allocated in source occurrence order in the default (or first) scene; additional occurrences remain original and unpartitioned.',
  'Source bytes remain available separately; the simplified GLB cannot restore discarded geometry.',
  'Occurrence triangle counts sum one mesh per source node; GPU-instanced copy counts are not expanded.',
];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validateProfile(profile) {
  const config = { lockBorder: false, attributeWeight: 1, ...profile };
  if (typeof config.id !== 'string' || !config.id) throw new Error('Profile id is required');
  if (!Number.isFinite(config.ratio) || config.ratio < 0 || config.ratio > 1) throw new Error(`Invalid ratio for ${config.id}`);
  if (!Number.isFinite(config.error) || config.error < 0) throw new Error(`Invalid error for ${config.id}`);
  if (!Number.isFinite(config.attributeWeight) || config.attributeWeight < 0) throw new Error(`Invalid attributeWeight for ${config.id}`);
  if (typeof config.lockBorder !== 'boolean') throw new Error(`Invalid lockBorder for ${config.id}`);
  return {
    id: config.id, ratio: config.ratio, error: config.error,
    lockBorder: config.lockBorder, attributeWeight: config.attributeWeight,
  };
}

function triangleCount(primitive) {
  const count = primitive.getIndices()?.getCount() ?? primitive.getAttribute('POSITION')?.getCount() ?? 0;
  if (primitive.getMode() === 4) return Math.floor(count / 3);
  if (primitive.getMode() === 5 || primitive.getMode() === 6) return Math.max(0, count - 2);
  return 0;
}

function meshTriangles(mesh) {
  return mesh.listPrimitives().reduce((total, primitive) => total + triangleCount(primitive), 0);
}

function stats(document, bytes) {
  const root = document.getRoot();
  return {
    bytes: bytes.length,
    uniqueMeshTriangles: root.listMeshes().reduce((total, mesh) => total + meshTriangles(mesh), 0),
    occurrenceTriangles: root.listNodes().reduce((total, node) => total + (node.getMesh() ? meshTriangles(node.getMesh()) : 0), 0),
  };
}

// Keep unsupported or extension-dependent mesh occurrences together. A protected mesh may be
// shared with an otherwise static node, so conservatively protect every occurrence of that mesh.
function protectedMeshes(document) {
  const root = document.getRoot();
  const protectedMap = new Map();
  function mark(mesh, reason) {
    if (!mesh) return;
    if (!protectedMap.has(mesh)) protectedMap.set(mesh, new Set());
    protectedMap.get(mesh).add(reason);
  }
  for (const node of root.listNodes()) {
    if (node.getSkin()) mark(node.getMesh(), 'skin');
    if (node.getWeights().length) mark(node.getMesh(), 'node morph weights');
    if (node.listExtensions().length) mark(node.getMesh(), 'node extension');
  }
  for (const animation of root.listAnimations()) {
    for (const channel of animation.listChannels()) {
      const target = channel.getTargetNode();
      if (!target) throw new Error('Unsupported animation target');
      target.traverse(node => mark(node.getMesh(), 'animated subtree'));
    }
  }
  const globalGeometryExtension = ['KHR_mesh_primitive_restart', 'EXT_mesh_features', 'EXT_structural_metadata']
    .find(name => document.hasExtension(name));
  for (const mesh of root.listMeshes()) {
    if (globalGeometryExtension) mark(mesh, globalGeometryExtension);
    if (mesh.listExtensions().length) mark(mesh, 'mesh extension');
    if (Object.keys(mesh.getExtras()).length) mark(mesh, 'mesh extras with unknown semantics');
    if (mesh.getWeights().length) mark(mesh, 'mesh morph weights');
    if (!mesh.listPrimitives().length) mark(mesh, 'empty mesh');
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.listTargets().length) mark(mesh, 'morph targets');
      if (primitive.listExtensions().length) mark(mesh, 'primitive extension');
      if (Object.keys(primitive.getExtras()).length) mark(mesh, 'primitive extras with unknown semantics');
      if (primitive.getMode() !== 4) mark(mesh, 'non-triangle primitive');
      // Splitting blended or transmissive draws can change sorting even before simplification.
      const material = primitive.getMaterial();
      if (material?.getAlphaMode() === 'BLEND' || material?.getExtension('KHR_materials_transmission') ||
          material?.getExtension('KHR_materials_diffuse_transmission')) mark(mesh, 'order-sensitive material');
      const position = primitive.getAttribute('POSITION');
      if (!position || position.getElementSize() !== 3 || !position.getCount() || !triangleCount(primitive)) {
        mark(mesh, 'missing or empty triangle data');
        continue;
      }
      for (const semantic of primitive.listSemantics()) {
        const attribute = primitive.getAttribute(semantic);
        if (!/^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+|COLOR_\d+)$/.test(semantic) ||
            attribute.listExtensions().length || Object.keys(attribute.getExtras()).length || attribute.getCount() !== position.getCount() ||
            !attribute.getArray() || [5130, 5131].includes(attribute.getComponentType())) {
          mark(mesh, 'unsupported vertex attribute');
        }
      }
      const indices = primitive.getIndices();
      if (indices?.listExtensions().length || (indices && Object.keys(indices.getExtras()).length)) mark(mesh, 'index accessor extension or extras');
    }
  }
  return protectedMap;
}

function floatElements(accessor) {
  const size = accessor.getElementSize();
  const result = new Float32Array(accessor.getCount() * size);
  const element = [];
  for (let index = 0; index < accessor.getCount(); index++) {
    accessor.getElement(index, element);
    result.set(element, index * size);
  }
  if (result.some(value => !Number.isFinite(value))) throw new Error('Non-finite vertex data');
  return result;
}

function sourceIndices(primitive) {
  const vertexCount = primitive.getAttribute('POSITION').getCount();
  const source = primitive.getIndices()?.getArray();
  const indices = source ? Uint32Array.from(source) : Uint32Array.from({ length: vertexCount }, (_, i) => i);
  if (indices.length % 3 !== 0 || indices.some(index => index >= vertexCount)) throw new Error('Invalid triangle indices');
  return indices;
}

// Position equality is used ONLY for finding shared edges across UV/tangent seams. Reference
// construction still uses the distinct source vertices, including their exact UVs and normals.
function connectedComponents(indices, positions) {
  const positionIds = new Map();
  const remap = new Uint32Array(positions.length / 3);
  for (let vertex = 0; vertex < remap.length; vertex++) {
    const offset = vertex * 3;
    const key = `${positions[offset]},${positions[offset + 1]},${positions[offset + 2]}`;
    if (!positionIds.has(key)) positionIds.set(key, positionIds.size);
    remap[vertex] = positionIds.get(key);
  }
  const triangleCount = indices.length / 3;
  const parents = Uint32Array.from({ length: triangleCount }, (_, i) => i);
  function find(index) {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }
  function union(a, b) {
    a = find(a);
    b = find(b);
    if (a !== b) parents[Math.max(a, b)] = Math.min(a, b);
  }
  const edges = new Map();
  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const corners = [0, 1, 2].map(corner => remap[indices[triangle * 3 + corner]]);
    for (let corner = 0; corner < 3; corner++) {
      const a = corners[corner], b = corners[(corner + 1) % 3];
      if (a === b) continue;
      const key = `${Math.min(a, b)},${Math.max(a, b)}`;
      if (edges.has(key)) union(triangle, edges.get(key));
      else edges.set(key, triangle);
    }
  }
  const components = new Map();
  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const root = find(triangle);
    if (!components.has(root)) components.set(root, { id: root, triangles: [], centroid: [0, 0, 0] });
    const component = components.get(root);
    component.triangles.push(triangle);
    for (let corner = 0; corner < 3; corner++) {
      const offset = indices[triangle * 3 + corner] * 3;
      for (let axis = 0; axis < 3; axis++) component.centroid[axis] += positions[offset + axis];
    }
  }
  for (const component of components.values()) {
    component.centroid = component.centroid.map(value => value / (component.triangles.length * 3));
  }
  return [...components.values()];
}

function spatialGroups(components, maximum) {
  const groups = [components];
  // Split the broadest centroid span at the median, never through a connected component.
  while (groups.length < maximum) {
    let best = null;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (group.length < 2) continue;
      for (let axis = 0; axis < 3; axis++) {
        let min = Infinity, max = -Infinity;
        for (const component of group) {
          min = Math.min(min, component.centroid[axis]);
          max = Math.max(max, component.centroid[axis]);
        }
        const span = max - min;
        if (!best || span > best.span || (span === best.span && group.length > groups[best.i].length)) best = { i, axis, span };
      }
    }
    if (!best) break;
    const group = groups[best.i].slice().sort((a, b) => a.centroid[best.axis] - b.centroid[best.axis] || a.id - b.id);
    const mid = Math.floor(group.length / 2);
    groups.splice(best.i, 1, group.slice(0, mid), group.slice(mid));
  }
  return groups.map(group => ({
    componentIds: group.map(component => component.id).sort((a, b) => a - b),
    triangles: group.flatMap(component => component.triangles).sort((a, b) => a - b),
  })).sort((a, b) => a.triangles[0] - b.triangles[0]);
}

// [start, count] pairs in source triangle ordinal order (zero-based). Together the control
// ranges cover every source triangle once per editable occurrence, including degenerates.
function triangleRanges(triangles) {
  const ranges = [];
  for (const triangle of triangles) {
    const previous = ranges.at(-1);
    if (previous && previous[0] + previous[1] === triangle) previous[1]++;
    else ranges.push([triangle, 1]);
  }
  return ranges;
}

function subsetPrimitive(document, original, source, triangles) {
  const primitive = document.createPrimitive().setMode(original.getMode()).setExtras(original.getExtras())
    .setMaterial(original.getMaterial());
  const vertices = [];
  const remap = new Map();
  const outputIndices = new Uint32Array(triangles.length * 3);
  for (let i = 0; i < triangles.length; i++) {
    for (let corner = 0; corner < 3; corner++) {
      const index = source[triangles[i] * 3 + corner];
      if (!remap.has(index)) {
        remap.set(index, vertices.length);
        vertices.push(index);
      }
      outputIndices[i * 3 + corner] = remap.get(index);
    }
  }
  for (const semantic of original.listSemantics()) {
    const attribute = original.getAttribute(semantic);
    const values = attribute.getArray();
    const size = attribute.getElementSize();
    const subset = new values.constructor(vertices.length * size);
    vertices.forEach((sourceIndex, i) => subset.set(values.subarray(sourceIndex * size, (sourceIndex + 1) * size), i * size));
    primitive.setAttribute(semantic, document.createAccessor(attribute.getName()).setType(attribute.getType())
      .setArray(subset).setNormalized(attribute.getNormalized()).setBuffer(attribute.getBuffer()).setExtras(attribute.getExtras()));
  }
  const IndexType = vertices.length <= 65535 ? Uint16Array : Uint32Array;
  const indexBuffer = original.getIndices()?.getBuffer() ?? original.getAttribute('POSITION').getBuffer();
  primitive.setIndices(document.createAccessor().setType('SCALAR').setArray(new IndexType(outputIndices)).setBuffer(indexBuffer));
  return primitive;
}

function hasNonRootParent(property) {
  return property.listParents().some(parent => parent.propertyType !== PropertyType.ROOT);
}

function disposePrimitive(primitive) {
  const accessors = [...primitive.listAttributes(), primitive.getIndices()].filter(Boolean);
  primitive.dispose();
  for (const accessor of new Set(accessors)) {
    if (!hasNonRootParent(accessor)) accessor.dispose();
  }
}

function discardUnusedMesh(mesh) {
  if (hasNonRootParent(mesh)) return;
  const primitives = mesh.listPrimitives();
  mesh.dispose();
  for (const primitive of primitives) {
    if (!hasNonRootParent(primitive)) disposePrimitive(primitive);
  }
}

function partitionReference(document, sourceSHA256, maximum) {
  const root = document.getRoot();
  const sourceNodes = root.listNodes();
  const sourceMeshes = root.listMeshes();
  const protectedMap = protectedMeshes(document);
  const defaultSceneNodes = new Set();
  const defaultScene = root.getDefaultScene() ?? root.listScenes()[0];
  for (const child of defaultScene?.listChildren() ?? []) child.traverse(node => defaultSceneNodes.add(node));
  const plans = new Map();
  const occurrences = [];
  const controls = [];
  const protectedOccurrences = [];
  const existingNames = new Set(sourceNodes.map(node => node.getName()));
  const touched = new Set();
  let remaining = maximum;

  for (const [sourceNodeIndex, node] of sourceNodes.entries()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const sourceMeshIndex = sourceMeshes.indexOf(mesh);
    const primitives = mesh.listPrimitives();
    const reasons = protectedMap.has(mesh) ? [...protectedMap.get(mesh)] : [];
    if (!defaultSceneNodes.has(node)) reasons.push('outside default scene');
    if (primitives.length > remaining) reasons.push('control budget');
    if (reasons.length) {
      protectedOccurrences.push({ sourceNodeIndex, sourceMeshIndex, name: node.getName(), triangles: meshTriangles(mesh), reasons });
      continue;
    }
    const primitiveOccurrences = [];
    for (const [sourcePrimitiveIndex, primitive] of primitives.entries()) {
      if (!plans.has(primitive)) {
        const indices = sourceIndices(primitive);
        const positions = floatElements(primitive.getAttribute('POSITION'));
        plans.set(primitive, { indices, components: connectedComponents(indices, positions), groupsByCount: new Map() });
      }
      primitiveOccurrences.push({ sourcePrimitiveIndex, primitive, plan: plans.get(primitive), groupCount: 1 });
      remaining--;
    }
    occurrences.push({ sourceNodeIndex, sourceMeshIndex, node, mesh, primitiveOccurrences });
  }

  // Give each eligible primitive occurrence one group first, then allocate spare controls to
  // the largest groups that still have disconnected components to split. Repeat geometries
  // with equal allocations share the same partitioned reference mesh prototypes.
  const primitiveOccurrences = occurrences.flatMap(occurrence => occurrence.primitiveOccurrences);
  while (remaining > 0) {
    const splittable = primitiveOccurrences.filter(item => item.groupCount < item.plan.components.length);
    if (!splittable.length) break;
    splittable.sort((a, b) => b.plan.indices.length / b.groupCount - a.plan.indices.length / a.groupCount);
    splittable[0].groupCount++;
    remaining--;
  }

  for (const occurrence of occurrences) {
    const { sourceNodeIndex, sourceMeshIndex, node, mesh } = occurrence;
    for (const item of occurrence.primitiveOccurrences) {
      const { plan, primitive, sourcePrimitiveIndex, groupCount } = item;
      if (!plan.groupsByCount.has(groupCount)) {
        const groups = spatialGroups(plan.components, groupCount).map((group, groupIndex) => {
          const referencePrimitive = subsetPrimitive(document, primitive, plan.indices, group.triangles);
          const referenceMesh = document.createMesh(`${mesh.getName()}_p${sourcePrimitiveIndex}_g${groupCount}_${groupIndex}`)
            .setExtras(mesh.getExtras()).addPrimitive(referencePrimitive);
          return {
            referenceMesh, groupIndex, groupCount,
            componentIds: group.componentIds, sourceTriangleRanges: triangleRanges(group.triangles),
            sourceTriangles: group.triangles.length,
            grouping: plan.components.length === 1 ? 'single-connected-component' : 'spatial-component-group',
          };
        });
        plan.groupsByCount.set(groupCount, groups);
      }
      for (const group of plan.groupsByCount.get(groupCount)) {
        const { referenceMesh, ...metadata } = group;
        const id = `edit_control_n${sourceNodeIndex}_m${sourceMeshIndex}_p${sourcePrimitiveIndex}_g${groupCount}_${metadata.groupIndex}_${sourceSHA256.slice(0, 16)}`;
        if (existingNames.has(id)) throw new Error(`Control name collision: ${id}`);
        existingNames.add(id);
        const control = { id, sourceNodeIndex, sourceMeshIndex, sourcePrimitiveIndex, sourceNodeName: node.getName(), ...metadata };
        controls.push(control);
        const child = document.createNode(id).setMesh(referenceMesh).setExtras({ editControlId: id });
        node.addChild(child);
      }
    }
    node.setMesh(null);
    touched.add(mesh);
  }
  for (const mesh of touched) discardUnusedMesh(mesh);
  return { controls, protectedOccurrences };
}

function weightedAttributes(primitive, weight) {
  const attributes = [];
  const weights = [];
  for (const semantic of primitive.listSemantics()) {
    if (semantic === 'POSITION') continue;
    const attribute = primitive.getAttribute(semantic);
    const factor = semantic.startsWith('TEXCOORD_') ? 1 : semantic === 'TANGENT' ? 0.25 : 0.5;
    attributes.push({ values: floatElements(attribute), size: attribute.getElementSize() });
    for (let i = 0; i < attribute.getElementSize(); i++) weights.push(weight * factor);
  }
  if (weights.length > 32) throw new Error('Too many weighted vertex attributes');
  const count = primitive.getAttribute('POSITION').getCount();
  const values = new Float32Array(count * weights.length);
  for (let vertex = 0; vertex < count; vertex++) {
    let offset = vertex * weights.length;
    for (const attribute of attributes) {
      values.set(attribute.values.subarray(vertex * attribute.size, (vertex + 1) * attribute.size), offset);
      offset += attribute.size;
    }
  }
  return { values, weights };
}

function simplifyMesh(document, mesh, profile) {
  const original = mesh.listPrimitives()[0];
  const referenceTriangles = triangleCount(original);
  if (profile.ratio === 1 || referenceTriangles < 2) return { mesh, choice: 'original-no-reduction', candidateTriangles: referenceTriangles, measuredError: 0 };
  const primitive = original.clone();
  // Weld only vertices equal in every attribute; this preserves distinct texture/normal seams.
  const buffer = original.getAttribute('POSITION').getBuffer();
  weldPrimitive(primitive, { overwrite: true });
  primitive.getIndices().setBuffer(buffer);
  const positions = floatElements(primitive.getAttribute('POSITION'));
  const indices = Uint32Array.from(primitive.getIndices().getArray());
  const scale = MeshoptSimplifier.getScale(positions, 3);
  if (!(scale > 0) || !Number.isFinite(scale)) {
    disposePrimitive(primitive);
    return { mesh, choice: 'original-no-reduction', candidateTriangles: referenceTriangles, measuredError: 0 };
  }
  const flags = profile.lockBorder ? ['LockBorder'] : [];
  const target = Math.max(3, Math.floor(referenceTriangles * profile.ratio) * 3);
  const { values, weights } = weightedAttributes(primitive, profile.attributeWeight);
  const [reduced, error] = weights.length && profile.attributeWeight > 0
    ? MeshoptSimplifier.simplifyWithAttributes(indices, positions, 3, values, weights.length, weights, null, target, profile.error, flags)
    : MeshoptSimplifier.simplify(indices, positions, 3, target, profile.error, flags);
  // Never emit an empty control, even if the simplifier regards all of that geometry as negligible.
  if (!Number.isFinite(error) || reduced.length < 3 || reduced.length % 3 || reduced.length >= indices.length) {
    disposePrimitive(primitive);
    return { mesh, choice: 'original-no-reduction', candidateTriangles: referenceTriangles, measuredError: 0 };
  }
  const previousIndices = primitive.getIndices();
  primitive.setIndices(document.createAccessor().setType('SCALAR').setArray(reduced).setBuffer(previousIndices.getBuffer()));
  if (!hasNonRootParent(previousIndices)) previousIndices.dispose();
  compactPrimitive(primitive);
  primitive.getIndices().setBuffer(buffer);
  const reducedMesh = document.createMesh(mesh.getName()).setExtras(mesh.getExtras()).addPrimitive(primitive);
  return {
    mesh: reducedMesh, choice: 'simplified', candidateTriangles: triangleCount(primitive),
    measuredError: error, localExtent: scale,
  };
}

function validateControls(profileIds, controlIds, fallbackByProfile, overridesByProfile) {
  for (const table of [fallbackByProfile, overridesByProfile]) {
    for (const id of Object.keys(table)) {
      if (!profileIds.has(id)) throw new Error(`Unknown profile: ${id}`);
    }
  }
  for (const fallback of Object.values(fallbackByProfile)) {
    if (!Array.isArray(fallback)) throw new Error('Control fallbacks must be an array');
    for (const id of fallback) if (!controlIds.has(id)) throw new Error(`Unknown fallback control: ${id}`);
  }
  for (const overrides of Object.values(overridesByProfile)) {
    for (const id of Object.keys(overrides)) if (!controlIds.has(id)) throw new Error(`Unknown override control: ${id}`);
  }
}

function candidateDocument(reference, controls, profile, fallback, overrides) {
  const document = cloneDocument(reference);
  const nodes = new Map(document.getRoot().listNodes().map(node => [node.getExtras().editControlId, node]));
  const alternatives = new Map();
  const receipt = [];
  const touched = new Set();
  const fallbackSet = new Set(fallback);
  for (const control of controls) {
    const node = nodes.get(control.id);
    if (!node || node.getName() !== control.id || !node.getMesh()) throw new Error(`Missing reference control: ${control.id}`);
    const mesh = node.getMesh();
    const localProfile = validateProfile({ ...profile, ...overrides[control.id], id: profile.id });
    if (fallbackSet.has(control.id)) {
      receipt.push({ id: control.id, referenceTriangles: control.sourceTriangles, candidateTriangles: control.sourceTriangles,
        choice: 'original-fallback', profile: localProfile, measuredError: 0 });
      continue;
    }
    if (!alternatives.has(mesh)) alternatives.set(mesh, new Map());
    const key = JSON.stringify(localProfile);
    const cache = alternatives.get(mesh);
    if (!cache.has(key)) cache.set(key, simplifyMesh(document, mesh, localProfile));
    const { mesh: replacement, ...result } = cache.get(key);
    node.setMesh(replacement);
    touched.add(mesh);
    receipt.push({ id: control.id, referenceTriangles: control.sourceTriangles, profile: localProfile, ...result });
  }
  for (const mesh of touched) discardUnusedMesh(mesh);
  return { document, controls: receipt };
}

/**
 * Compile one immutable GLB into a matched partitioned reference and one or more candidates.
 * Controls are source-revision scoped. To assemble a candidate with selected original controls,
 * replay with exactly the same maxControls and supply fallbackByProfile: { [profileId]: [controlId] }.
 * Optional overridesByProfile maps profile IDs to per-control partial profile objects.
 */
export async function compileEditGeometry(inputBytes, options = {}) {
  const sourceBytes = Buffer.from(inputBytes);
  const sourceSHA256 = sha256(sourceBytes);
  const { maxControls = 6, profiles = DEFAULT_PROFILES, fallbackByProfile = {}, overridesByProfile = {} } = options;
  if (!Number.isInteger(maxControls) || maxControls < 1 || maxControls > 8) throw new Error('maxControls must be between 1 and 8 per asset');
  if (!Array.isArray(profiles) || !profiles.length) throw new Error('At least one candidate profile is required');
  const configs = profiles.map(validateProfile);
  const profileIds = new Set(configs.map(profile => profile.id));
  if (profileIds.size !== configs.length) throw new Error('Duplicate profile id');
  await Promise.all([MeshoptDecoder.ready, MeshoptSimplifier.ready]);
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const input = await io.binaryToJSON(sourceBytes);
  const supported = new Set(ALL_EXTENSIONS.map(extension => extension.EXTENSION_NAME));
  const unsupported = [...new Set([...(input.json.extensionsUsed ?? []), ...(input.json.extensionsRequired ?? [])])]
    .filter(name => !supported.has(name));
  if (unsupported.length) throw new Error(`Unrecognized GLB extensions: ${unsupported.join(', ')}`);
  const reference = await io.readJSON(input);
  const source = stats(reference, sourceBytes);
  const { controls, protectedOccurrences } = partitionReference(reference, sourceSHA256, maxControls);
  validateControls(profileIds, new Set(controls.map(control => control.id)), fallbackByProfile, overridesByProfile);
  // Use decoded source accessors without adding compression or quantization. The source GLB is
  // separately returned byte-for-byte, and no editable geometry is promised for a protected node.
  if (reference.hasExtension('EXT_meshopt_compression')) reference.disposeExtension('EXT_meshopt_compression');
  const referenceBytes = controls.length ? Buffer.from(await io.writeBinary(reference)) : Buffer.from(sourceBytes);
  const receipt = {
    schemaVersion: 1, sourceSHA256, source, referenceSHA256: sha256(referenceBytes),
    reference: controls.length ? stats(reference, referenceBytes) : source,
    maxControls, controls, protectedOccurrences, limitations: LIMITATIONS,
  };
  const candidates = [];
  for (const profile of configs) {
    const candidate = candidateDocument(reference, controls, profile, fallbackByProfile[profile.id] ?? [], overridesByProfile[profile.id] ?? {});
    const bytes = controls.length ? Buffer.from(await io.writeBinary(candidate.document)) : Buffer.from(sourceBytes);
    candidates.push({ id: profile.id, bytes, receipt: {
      sourceSHA256, referenceSHA256: receipt.referenceSHA256, candidateSHA256: sha256(bytes), profile,
      stats: controls.length ? stats(candidate.document, bytes) : source,
      controls: candidate.controls, protectedOccurrences, limitations: LIMITATIONS,
    } });
  }
  return { sourceBytes, referenceBytes, candidates, receipt };
}
