/** Private research derivative; requires an explicit fragment clip in every render pass. */
import { createHash } from 'node:crypto';
import { NodeIO, PropertyType } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';

export const CARD_CLIP_SEMANTIC = '_MORPHIV_CARD_CLIP';
const EPS32 = 2 ** -23;
const BOUNDED_LIMITS = Object.freeze({ relativePosition: 1e-4, absoluteUV: 5e-7, normal: 1e-4, minRelativeArea: 0.001 });
const LIMITATIONS = [
  'Private shader-only derivative. A standard GLB renderer draws the enlarged triangles incorrectly.',
  'All beauty, alpha mask, selection, depth and shadow passes must discard interpolated card coordinates outside [0,1].',
  'The oversized triangle has twice the unclipped area of its source planar parallelogram; fill cost and bounds can increase.',
  'The affine checks use a small Float32 rounding tolerance. Raster edges, derivatives, clipping, and shader behavior still require actual validation.',
  'Source GLB is the exact interchange and editing fallback. No interpretation of arbitrary face edits or deformations is certified.',
];

function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function triCount(primitive) {
  const count = primitive.getIndices()?.getCount() ?? primitive.getAttribute('POSITION')?.getCount() ?? 0;
  return primitive.getMode() === 4 ? count / 3 : 0;
}
function meshCount(mesh) { return mesh.listPrimitives().reduce((sum, primitive) => sum + triCount(primitive), 0); }
function hasParent(property) { return property.listParents().some(parent => parent.propertyType !== PropertyType.ROOT); }
function removeAccessor(accessor) { if (accessor && !hasParent(accessor)) accessor.dispose(); }

function protectedMeshes(document) {
  const root = document.getRoot();
  const result = new Set();
  for (const node of root.listNodes()) {
    if (node.getSkin() || node.getWeights().length || node.listExtensions().length) result.add(node.getMesh());
  }
  for (const animation of root.listAnimations()) {
    for (const channel of animation.listChannels()) {
      const target = channel.getTargetNode();
      if (!target) throw new Error('Unsupported animation target');
      target.traverse(node => result.add(node.getMesh()));
    }
  }
  for (const mesh of root.listMeshes()) {
    if (mesh.getWeights().length || mesh.listExtensions().length || Object.keys(mesh.getExtras()).length ||
        mesh.listPrimitives().some(primitive => primitive.listTargets().length || primitive.listExtensions().length)) result.add(mesh);
  }
  if (['KHR_mesh_primitive_restart', 'EXT_mesh_features', 'EXT_structural_metadata'].some(name => document.hasExtension(name))) {
    for (const mesh of root.listMeshes()) result.add(mesh);
  }
  return result;
}

function attributeData(primitive) {
  if (primitive.getMode() !== 4 || Object.keys(primitive.getExtras()).length) return null;
  const material = primitive.getMaterial();
  if (material?.getAlphaMode() !== 'MASK' || material.getExtension('KHR_materials_transmission') ||
      material.getExtension('KHR_materials_diffuse_transmission')) return null;
  const position = primitive.getAttribute('POSITION');
  if (!position || position.getElementSize() !== 3 || !position.getCount()) return null;
  const attributes = [];
  for (const semantic of primitive.listSemantics()) {
    const accessor = primitive.getAttribute(semantic);
    const values = accessor.getArray();
    if (!/^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+|COLOR_\d+)$/.test(semantic) || accessor.listExtensions().length ||
        Object.keys(accessor.getExtras()).length || accessor.getCount() !== position.getCount() ||
        !(values instanceof Float32Array) || accessor.getNormalized() || values.some(value => !Number.isFinite(value))) return null;
    attributes.push({ semantic, accessor, values, size: accessor.getElementSize(), output: [] });
  }
  const existingIndices = primitive.getIndices();
  if (existingIndices && (existingIndices.listExtensions().length || Object.keys(existingIndices.getExtras()).length)) return null;
  const indices = existingIndices ? existingIndices.getArray() : Uint32Array.from({ length: position.getCount() }, (_, i) => i);
  if (indices.length % 3 || indices.some(index => index >= position.getCount())) return null;
  return { indices, attributes, position: position.getArray(), count: position.getCount() };
}

function vertexValues(attribute, vertex) {
  return attribute.values.subarray(vertex * attribute.size, (vertex + 1) * attribute.size);
}

function sameVertex(attributes, a, b) {
  return attributes.every(attribute => vertexValues(attribute, a).every((value, i) => value === vertexValues(attribute, b)[i]));
}

function positionalEdges(data) {
  const ids = new Map();
  const remap = new Uint32Array(data.count);
  for (let vertex = 0; vertex < data.count; vertex++) {
    const offset = vertex * 3;
    const key = `${data.position[offset]},${data.position[offset + 1]},${data.position[offset + 2]}`;
    if (!ids.has(key)) ids.set(key, ids.size);
    remap[vertex] = ids.get(key);
  }
  const faceEdges = [];
  const edges = new Map();
  for (let face = 0; face < data.indices.length / 3; face++) {
    const corners = Array.from(data.indices.subarray(face * 3, face * 3 + 3));
    const groups = [];
    for (let side = 0; side < 3; side++) {
      const a = remap[corners[side]], b = remap[corners[(side + 1) % 3]];
      const key = `${Math.min(a, b)},${Math.max(a, b)}`;
      if (!edges.has(key)) edges.set(key, []);
      const group = edges.get(key);
      group.push({ face, side, a, b });
      groups.push(group);
    }
    faceEdges.push(groups);
  }
  return { faceEdges, remap };
}

function affineCard(data, edge, other, remap) {
  if (edge.a === edge.b || edge.a !== other.b || edge.b !== other.a) return null;
  const first = data.indices.subarray(edge.face * 3, edge.face * 3 + 3);
  const second = data.indices.subarray(other.face * 3, other.face * 3 + 3);
  const e1 = first[edge.side], e2 = first[(edge.side + 1) % 3], origin = first[(edge.side + 2) % 3];
  const opposite = second[(other.side + 2) % 3];
  if (new Set([e1, e2, origin, opposite].map(vertex => remap[vertex])).size !== 4) return null;
  if (!sameVertex(data.attributes, e1, second[(other.side + 1) % 3]) ||
      !sameVertex(data.attributes, e2, second[other.side])) return null;
  const positions = data.attributes.find(attribute => attribute.semantic === 'POSITION');
  const a = vertexValues(positions, origin), b = vertexValues(positions, e1), c = vertexValues(positions, e2);
  const u = b.map((value, i) => value - a[i]), v = c.map((value, i) => value - a[i]);
  const edgeScale = Math.max(Math.hypot(...u), Math.hypot(...v));
  const area = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
  if (!(edgeScale > 0) || area <= edgeScale * edgeScale * 8 * EPS32) return null;
  const enlarged = [];
  let maxPositionResidual = 0, maxAttributeResidual = 0;
  for (const attribute of data.attributes) {
    const p = vertexValues(attribute, origin), q = vertexValues(attribute, e1);
    const r = vertexValues(attribute, e2), s = vertexValues(attribute, opposite);
    const constant = ['NORMAL', 'TANGENT'].includes(attribute.semantic);
    const values = [[], [], []];
    for (let i = 0; i < attribute.size; i++) {
      // Standard vertex shaders normalize transformed normals/tangents before interpolation.
      // Require constant values there; affine but varying normals are not generally equivalent.
      if (constant && (q[i] !== p[i] || r[i] !== p[i] || s[i] !== p[i])) return null;
      const extent = attribute.semantic === 'POSITION' ? edgeScale : Math.max(Math.abs(q[i] - p[i]), Math.abs(r[i] - p[i]), 1);
      const magnitude = Math.max(Math.abs(p[i]), Math.abs(q[i]), Math.abs(r[i]), Math.abs(s[i]), extent);
      const tolerance = Math.min(8 * EPS32 * extent, 4 * EPS32 * magnitude);
      const residual = Math.abs(s[i] - (q[i] + r[i] - p[i]));
      if (residual > tolerance) return null;
      if (attribute.semantic === 'POSITION') maxPositionResidual = Math.max(maxPositionResidual, residual);
      else maxAttributeResidual = Math.max(maxAttributeResidual, residual);
      const q2 = Math.fround(2 * q[i] - p[i]), r2 = Math.fround(2 * r[i] - p[i]);
      if (!Number.isFinite(q2) || !Number.isFinite(r2)) return null;
      if (attribute.semantic.startsWith('COLOR_') && (q2 < 0 || q2 > 1 || r2 < 0 || r2 > 1)) return null;
      values[0].push(p[i]); values[1].push(q2); values[2].push(r2);
    }
    enlarged.push(values);
  }
  return { enlarged, maxPositionResidual, maxAttributeResidual };
}

// The bounded profile is separately opt-in and explicitly lossy. Verify all six physical
// source corners against the decoded Float32 oversized triangle, including both seam copies.
function boundedCard(data, edge, other, remap, fit) {
  if (edge.a === edge.b || edge.a !== other.b || edge.b !== other.a) return null;
  const first = data.indices.subarray(edge.face * 3, edge.face * 3 + 3);
  const second = data.indices.subarray(other.face * 3, other.face * 3 + 3);
  const e1 = first[edge.side], e2 = first[(edge.side + 1) % 3], origin = first[(edge.side + 2) % 3];
  const opposite = second[(other.side + 2) % 3];
  if (new Set([e1, e2, origin, opposite].map(vertex => remap[vertex])).size !== 4) return null;
  const corners = [origin, e1, e2, opposite, second[(other.side + 1) % 3], second[other.side]];
  const coordinates = [[0, 0], [1, 0], [0, 1], [1, 1], [1, 0], [0, 1]];
  const positions = data.attributes.find(attribute => attribute.semantic === 'POSITION');
  if (!data.attributes.some(attribute => attribute.semantic === 'NORMAL') ||
      data.attributes.some(attribute => attribute.semantic === 'TANGENT')) return null;
  const a = vertexValues(positions, origin), b = vertexValues(positions, e1), c = vertexValues(positions, e2);
  const u = Array.from(b, (value, i) => value - a[i]), v = Array.from(c, (value, i) => value - a[i]);
  const edgeScale = Math.max(Math.hypot(...u), Math.hypot(...v));
  const area = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
  const relativeArea = area / (edgeScale * edgeScale);
  if (!(relativeArea > BOUNDED_LIMITS.minRelativeArea)) return null;
  const enlarged = [];
  let maxPositionResidual = 0, maxAttributeResidual = 0;
  const observed = { maxRelativePositionError: 0, maxAbsoluteUVError: 0, maxNormalError: 0, minRelativeArea: relativeArea };
  for (const attribute of data.attributes) {
    const p = vertexValues(attribute, origin), q = vertexValues(attribute, e1), r = vertexValues(attribute, e2), s = vertexValues(attribute, opposite);
    const isNormal = attribute.semantic === 'NORMAL';
    const isColor = attribute.semantic.startsWith('COLOR_');
    let constant = Array.from(p);
    if (isNormal && fit) {
      const mean = constant.map((_, i) => corners.reduce((sum, vertex) => sum + vertexValues(attribute, vertex)[i], 0) / corners.length);
      const length = Math.hypot(...mean);
      if (!(length > 0)) return null;
      constant = mean.map(value => Math.fround(value / length));
    }
    const values = [[], [], []];
    for (let i = 0; i < attribute.size; i++) {
      // Least-squares projection onto an affine parallelogram, still verified against all
      // six physical source corners after encoding, with the same thresholds as anchor mode.
      const d = fit ? (s[i] + p[i] - q[i] - r[i]) / 4 : 0;
      const p0 = isNormal || isColor ? constant[i] : Math.fround(p[i] - d);
      const q2 = isNormal || isColor ? constant[i] : Math.fround(2 * q[i] - p[i] + 3 * d);
      const r2 = isNormal || isColor ? constant[i] : Math.fround(2 * r[i] - p[i] + 3 * d);
      if (![p0, q2, r2].every(Number.isFinite)) return null;
      values[0].push(p0);
      values[1].push(q2);
      values[2].push(r2);
    }
    if (attribute.semantic === 'POSITION') {
      const encodedU = values[1].map((value, i) => (value - values[0][i]) / 2);
      const encodedV = values[2].map((value, i) => (value - values[0][i]) / 2);
      const encodedArea = Math.hypot(encodedU[1] * encodedV[2] - encodedU[2] * encodedV[1],
        encodedU[2] * encodedV[0] - encodedU[0] * encodedV[2], encodedU[0] * encodedV[1] - encodedU[1] * encodedV[0]);
      observed.minRelativeArea = Math.min(relativeArea, encodedArea / (edgeScale * edgeScale));
      if (!(observed.minRelativeArea > BOUNDED_LIMITS.minRelativeArea)) return null;
    }
    for (const [corner, vertex] of corners.entries()) {
      const [x, y] = coordinates[corner];
      const source = vertexValues(attribute, vertex);
      const differences = Array.from(source, (value, i) =>
        value - (values[0][i] + x * (values[1][i] - values[0][i]) / 2 + y * (values[2][i] - values[0][i]) / 2));
      if (attribute.semantic === 'POSITION') {
        const error = Math.hypot(...differences);
        if (error > BOUNDED_LIMITS.relativePosition * edgeScale) return null;
        maxPositionResidual = Math.max(maxPositionResidual, error);
        observed.maxRelativePositionError = Math.max(observed.maxRelativePositionError, error / edgeScale);
      } else if (isNormal) {
        const error = Math.hypot(...differences);
        if (error > BOUNDED_LIMITS.normal) return null;
        maxAttributeResidual = Math.max(maxAttributeResidual, error);
        observed.maxNormalError = Math.max(observed.maxNormalError, error);
      } else if (isColor) {
        if (differences.some(error => error !== 0)) return null;
      } else {
        const error = Math.max(...differences.map(Math.abs));
        if (error > BOUNDED_LIMITS.absoluteUV) return null;
        maxAttributeResidual = Math.max(maxAttributeResidual, error);
        observed.maxAbsoluteUVError = Math.max(observed.maxAbsoluteUVError, error);
      }
    }
    enlarged.push(values);
  }
  return { enlarged, maxPositionResidual, maxAttributeResidual, observed };
}

function cardPairs(data, profile) {
  const { faceEdges, remap } = positionalEdges(data);
  const pairs = new Map();
  const skipped = new Set();
  let isolatedPairs = 0;
  for (let face = 0; face < faceEdges.length; face++) {
    if (skipped.has(face)) continue;
    const neighbors = faceEdges[face].filter(group => group.length > 1);
    if (neighbors.length !== 1 || neighbors[0].length !== 2) continue;
    const edge = neighbors[0].find(item => item.face === face);
    const other = neighbors[0].find(item => item.face !== face);
    if (!other || other.face <= face || faceEdges[other.face].filter(group => group.length > 1).length !== 1) continue;
    isolatedPairs++;
    const card = profile === 'strict' ? affineCard(data, edge, other, remap) : boundedCard(data, edge, other, remap, profile === 'bounded-fit');
    if (!card) continue;
    pairs.set(face, card);
    skipped.add(other.face);
  }
  return { pairs, skipped, isolatedPairs };
}

function replacePrimitive(document, primitive, data, pairs, skipped) {
  const outputIndices = [], clips = [];
  const ordinaryVertices = new Map();
  function appendVertex(attributeValues, clip) {
    const index = clips.length / 2;
    clips.push(...clip);
    data.attributes.forEach((attribute, i) => attribute.output.push(...attributeValues[i]));
    return index;
  }
  for (let face = 0; face < data.indices.length / 3; face++) {
    if (skipped.has(face)) continue;
    const card = pairs.get(face);
    if (card) {
      const local = [[0, 0], [2, 0], [0, 2]];
      for (let corner = 0; corner < 3; corner++) outputIndices.push(appendVertex(card.enlarged.map(values => values[corner]), local[corner]));
    } else {
      for (let corner = 0; corner < 3; corner++) {
        const vertex = data.indices[face * 3 + corner];
        if (!ordinaryVertices.has(vertex)) ordinaryVertices.set(vertex, appendVertex(data.attributes.map(attribute => vertexValues(attribute, vertex)), [0.5, 0.5]));
        outputIndices.push(ordinaryVertices.get(vertex));
      }
    }
  }
  const buffer = primitive.getAttribute('POSITION').getBuffer();
  const previousIndices = primitive.getIndices();
  for (const attribute of data.attributes) {
    primitive.setAttribute(attribute.semantic, document.createAccessor(attribute.accessor.getName()).setType(attribute.accessor.getType())
      .setArray(Float32Array.from(attribute.output)).setBuffer(buffer));
  }
  primitive.setAttribute(CARD_CLIP_SEMANTIC, document.createAccessor().setType('VEC2').setArray(Float32Array.from(clips)).setBuffer(buffer));
  const IndexType = clips.length / 2 <= 65535 ? Uint16Array : Uint32Array;
  primitive.setIndices(document.createAccessor().setType('SCALAR').setArray(IndexType.from(outputIndices)).setBuffer(buffer));
  removeAccessor(previousIndices);
  for (const attribute of data.attributes) removeAccessor(attribute.accessor);
}

/** Converts isolated masked affine two-triangle cards in a partitioned reference GLB. */
export async function compileCardGeometry(inputBytes, { profile = 'strict' } = {}) {
  if (!['strict', 'bounded', 'bounded-fit'].includes(profile)) throw new Error('Unknown card geometry profile');
  const sourceBytes = Buffer.from(inputBytes);
  const sourceSHA256 = hash(sourceBytes);
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const input = await io.binaryToJSON(sourceBytes);
  const known = new Set(ALL_EXTENSIONS.map(extension => extension.EXTENSION_NAME));
  if ([...(input.json.extensionsUsed ?? []), ...(input.json.extensionsRequired ?? [])].some(name => !known.has(name))) throw new Error('Unknown source extension');
  if (input.json.meshes?.some(mesh => mesh.primitives.some(primitive => CARD_CLIP_SEMANTIC in primitive.attributes))) throw new Error('Input already uses private card clip semantic');
  const document = await io.readJSON(input);
  const root = document.getRoot();
  const protectedSet = protectedMeshes(document);
  const sourceTriangles = root.listMeshes().reduce((sum, mesh) => sum + meshCount(mesh), 0);
  const meshes = new Map();
  let cards = 0, isolatedPairs = 0, maxPositionResidual = 0, maxAttributeResidual = 0;
  const observedBounds = { maxRelativePositionError: 0, maxAbsoluteUVError: 0, maxNormalError: 0, minRelativeArea: null };
  for (const mesh of root.listMeshes()) {
    const result = { sourceTriangles: meshCount(mesh), cards: 0, isolatedPairs: 0 };
    meshes.set(mesh, result);
    if (!protectedSet.has(mesh)) {
      for (const primitive of mesh.listPrimitives()) {
        const data = attributeData(primitive);
        if (!data) continue;
        const pairs = cardPairs(data, profile);
        result.isolatedPairs += pairs.isolatedPairs;
        if (!pairs.pairs.size) continue;
        result.cards += pairs.pairs.size;
        for (const card of pairs.pairs.values()) {
          maxPositionResidual = Math.max(maxPositionResidual, card.maxPositionResidual);
          maxAttributeResidual = Math.max(maxAttributeResidual, card.maxAttributeResidual);
          if (card.observed) {
            observedBounds.maxRelativePositionError = Math.max(observedBounds.maxRelativePositionError, card.observed.maxRelativePositionError);
            observedBounds.maxAbsoluteUVError = Math.max(observedBounds.maxAbsoluteUVError, card.observed.maxAbsoluteUVError);
            observedBounds.maxNormalError = Math.max(observedBounds.maxNormalError, card.observed.maxNormalError);
            observedBounds.minRelativeArea = Math.min(observedBounds.minRelativeArea ?? Infinity, card.observed.minRelativeArea);
          }
        }
        replacePrimitive(document, primitive, data, pairs.pairs, pairs.skipped);
      }
    }
    cards += result.cards;
    isolatedPairs += result.isolatedPairs;
    result.candidateTriangles = meshCount(mesh);
  }
  const controls = root.listNodes().filter(node => node.getExtras().editControlId && node.getMesh()).map(node => ({
    id: node.getExtras().editControlId, ...meshes.get(node.getMesh()),
  }));
  const receipt = { sourceSHA256, profile, customRendererOnly: true, clipSemantic: CARD_CLIP_SEMANTIC, sourceTriangles,
    candidateTriangles: sourceTriangles - cards, removedTriangles: cards, cards, isolatedPairs,
    maxPositionResidual, maxAttributeResidual, controls, limitations: LIMITATIONS,
    ...(profile !== 'strict' ? { boundedLoss: true, bounds: BOUNDED_LIMITS, observedBounds,
      fit: profile === 'bounded-fit' ? 'least-squares four-corner affine projection and normalized mean of six normals' : 'anchored affine extrapolation and constant origin normal',
      additionalLimitation: 'Local anchor-edge-relative post-Float32 corner tolerances. Cards with varying colors or tangents are excluded. No raster, world-space or shading error bound.' } : {}) };
  if (!cards) return { bytes: sourceBytes, receipt: { ...receipt, candidateSHA256: sourceSHA256 } };
  root.setExtras({ ...root.getExtras(), morphivCardGeometry: { customRendererOnly: true, clipSemantic: CARD_CLIP_SEMANTIC, sourceSHA256,
    ...(profile !== 'strict' ? { profile, boundedLoss: true } : {}) } });
  if (document.hasExtension('EXT_meshopt_compression')) document.disposeExtension('EXT_meshopt_compression');
  const bytes = Buffer.from(await io.writeBinary(document));
  return { bytes, receipt: { ...receipt, candidateSHA256: hash(bytes) } };
}
