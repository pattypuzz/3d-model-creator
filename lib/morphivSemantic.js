'use strict';

const {createHash} = require('node:crypto');
const {TextDecoder} = require('node:util');

const SCHEMA = 'morphiv-semantic-v1';
const KINDS = new Set(['plant', 'hardscape', 'scene', 'other']);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SOURCES = 510;
const MAX_INVENTORY = 100000;
const MAX_OPERATIONS = 10000;
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
const REVISION_FIELD_BYTES = Buffer.byteLength(`,"revision":"${'0'.repeat(64)}"`);
const MAX_LENGTH = 100000;
const MAX_SCALE = 10000;
const MIN_POSITIVE = 0.000001;
const DOCUMENT_FIELDS = ['schema', 'version', 'id', 'name', 'description', 'kind', 'units', 'coordinateSystem', 'sources', 'operations', 'revision'];
const utf8 = new TextDecoder('utf-8', {fatal: true});

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

function record(value, label) {
  requireValid(value && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
  `${label} must be an object`);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireValid(typeof key === 'string' && !RESERVED.has(key) && descriptor.enumerable &&
      Object.hasOwn(descriptor, 'value'), `${label} has an invalid property`);
  }
}

function shape(value, label, required, optional = []) {
  record(value, label);
  for (const key of Object.keys(value)) {
    requireValid(required.includes(key) || optional.includes(key), `${label} has unknown field ${key}`);
  }
  for (const key of required) requireValid(Object.hasOwn(value, key), `${label} is missing ${key}`);
}

function array(value, label, max) {
  requireValid(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length <= max,
    `${label} must be an array of at most ${max} items`);
  requireValid(Reflect.ownKeys(value).length === value.length + 1, `${label} must be a dense array`);
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    requireValid(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'), `${label} must be a dense data array`);
  }
}

function safeId(value) {
  return typeof value === 'string' && ID.test(value) && !RESERVED.has(value);
}

function label(value, field) {
  requireValid(typeof value === 'string' && value.length <= 512 && value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f]/.test(value), `${field} must be a nonempty label of at most 512 characters`);
}

function description(value) {
  requireValid(typeof value === 'string' && value.length <= 16384 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value), 'Invalid description');
}

function between(value, min, max, field) {
  requireValid(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max,
    `${field} must be a finite number between ${min} and ${max}`);
}

function vector(value, size, min, max, field) {
  array(value, field, size);
  requireValid(value.length === size, `${field} must have ${size} coordinates`);
  value.forEach(item => between(item, min, max, field));
}

function index(value, field) {
  requireValid(Number.isSafeInteger(value) && value >= 0 && value < MAX_INVENTORY, `Invalid ${field}`);
}

function provenance(value) {
  record(value, 'Provenance');
  requireValid(Object.keys(value).length <= 32, 'Provenance has too many fields');
  for (const [key, entry] of Object.entries(value)) {
    requireValid(safeId(key), 'Invalid provenance key');
    requireValid(entry === null || typeof entry === 'boolean' ||
      (typeof entry === 'number' && Number.isFinite(entry)) ||
      (typeof entry === 'string' && entry.length <= 4096), `Invalid provenance value for ${key}`);
  }
}

function validateSource(source, inventory) {
  shape(source, 'Source', ['id', 'sha256', 'name', 'provenance', 'components', 'materials']);
  requireValid(safeId(source.id) && !inventory.sourceIds.has(source.id), 'Invalid or duplicate source ID');
  requireValid(typeof source.sha256 === 'string' && HASH.test(source.sha256), 'Invalid source SHA-256');
  label(source.name, 'Source name');
  provenance(source.provenance);
  inventory.sourceIds.add(source.id);

  const rootId = `${source.id}:root`;
  array(source.components, 'Source components', MAX_INVENTORY);
  requireValid(inventory.components.size + source.components.length <= MAX_INVENTORY, 'Too many document components');
  const components = new Map();
  for (const component of source.components) {
    shape(component, 'Component', ['id', 'name', 'parentId', 'nodeIndex', 'mesh']);
    requireValid(typeof component.mesh === 'boolean', 'Invalid component mesh flag');
    label(component.name, 'Component name');
    if (component.nodeIndex === null) {
      requireValid(component.id === rootId && component.parentId === null && !component.mesh, 'Invalid source root component');
    } else {
      index(component.nodeIndex, 'component node index');
      requireValid(component.id === `${source.id}:n${component.nodeIndex}` && typeof component.parentId === 'string', 'Invalid node component');
    }
    requireValid(!components.has(component.id), 'Duplicate component ID');
    components.set(component.id, component);
    inventory.components.set(component.id, component);
  }
  requireValid(components.has(rootId), 'Missing source root component');
  // Every node must reach its own source root exactly once, even if the input is unordered.
  const verified = new Set([rootId]);
  for (const component of components.values()) {
    const ancestors = new Set();
    let current = component;
    while (!verified.has(current.id)) {
      requireValid(!ancestors.has(current.id), 'Cyclic component parent hierarchy');
      ancestors.add(current.id);
      current = components.get(current.parentId);
      requireValid(current, 'Component parent is outside its source or missing');
    }
    for (const ancestor of ancestors) verified.add(ancestor);
  }

  array(source.materials, 'Source materials', MAX_INVENTORY);
  requireValid(inventory.materials.size + source.materials.length <= MAX_INVENTORY, 'Too many document materials');
  for (const material of source.materials) {
    shape(material, 'Material', ['id', 'index', 'name']);
    index(material.index, 'material index');
    label(material.name, 'Material name');
    requireValid(material.id === `${source.id}:m${material.index}` && !inventory.materials.has(material.id), 'Invalid or duplicate material ID');
    inventory.materials.add(material.id);
  }
}

function componentTarget(operation, inventory, meshOnly = false) {
  const component = inventory.components.get(operation.target);
  requireValid(component && (!meshOnly || component.mesh), 'Invalid component target');
  return component;
}

function rootTarget(target, inventory) {
  requireValid(inventory.components.get(target)?.nodeIndex === null, 'Operation requires a source root target');
}

function validateOperation(operation, inventory, groups, usedGroupIds, groupedTargets) {
  record(operation, 'Operation');
  switch (operation.kind) {
    case 'set-transform': {
      shape(operation, 'Transform', ['kind', 'target'], ['translation', 'rotation', 'scale']);
      componentTarget(operation, inventory);
      requireValid(Object.keys(operation).length > 2, 'Transform requires at least one field');
      if (Object.hasOwn(operation, 'translation')) vector(operation.translation, 3, -MAX_LENGTH, MAX_LENGTH, 'Translation');
      if (Object.hasOwn(operation, 'scale')) vector(operation.scale, 3, MIN_POSITIVE, MAX_SCALE, 'Scale');
      if (Object.hasOwn(operation, 'rotation')) {
        vector(operation.rotation, 4, -1, 1, 'Rotation');
        requireValid(Math.abs(Math.hypot(...operation.rotation) - 1) <= 1e-6, 'Rotation must be a normalized xyzw quaternion');
      }
      break;
    }
    case 'set-height':
      shape(operation, 'Height', ['kind', 'target', 'meters']);
      rootTarget(operation.target, inventory);
      between(operation.meters, MIN_POSITIVE, MAX_SCALE, 'Height');
      break;
    case 'bend':
      shape(operation, 'Bend', ['kind', 'target', 'axis', 'amount']);
      componentTarget(operation, inventory, true);
      requireValid(operation.axis === 'x' || operation.axis === 'z', 'Invalid bend axis');
      between(operation.amount, -1000, 1000, 'Bend amount');
      break;
    case 'sculpt':
      shape(operation, 'Sculpt', ['kind', 'target', 'center', 'radius', 'strength']);
      componentTarget(operation, inventory, true);
      vector(operation.center, 3, -MAX_LENGTH, MAX_LENGTH, 'Sculpt center');
      between(operation.radius, MIN_POSITIVE, 1000, 'Sculpt radius');
      between(operation.strength, -1000, 1000, 'Sculpt strength');
      break;
    case 'uv-transform':
      shape(operation, 'UV transform', ['kind', 'target', 'offset', 'scale']);
      componentTarget(operation, inventory, true);
      vector(operation.offset, 2, -MAX_SCALE, MAX_SCALE, 'UV offset');
      vector(operation.scale, 2, -MAX_SCALE, MAX_SCALE, 'UV scale');
      requireValid(operation.scale.every(value => Math.abs(value) >= MIN_POSITIVE), 'UV scale must be nonzero');
      break;
    case 'material':
      shape(operation, 'Material operation', ['kind', 'target'], ['color', 'roughness', 'metallic']);
      requireValid(inventory.materials.has(operation.target), 'Invalid material target');
      requireValid(Object.keys(operation).length > 2, 'Material operation requires at least one field');
      if (Object.hasOwn(operation, 'color')) vector(operation.color, 4, 0, 1, 'Material color');
      if (Object.hasOwn(operation, 'roughness')) between(operation.roughness, 0, 1, 'Roughness');
      if (Object.hasOwn(operation, 'metallic')) between(operation.metallic, 0, 1, 'Metallic');
      break;
    case 'rename':
      shape(operation, 'Rename', ['kind', 'target', 'name']);
      requireValid(inventory.components.has(operation.target) || inventory.materials.has(operation.target), 'Invalid rename target');
      label(operation.name, 'New name');
      break;
    case 'remove-source': {
      shape(operation, 'Remove source', ['kind', 'target']);
      rootTarget(operation.target, inventory);
      const prefix = operation.target.slice(0, -4);
      for (const id of inventory.components.keys()) if (id.startsWith(prefix)) inventory.components.delete(id);
      for (const id of inventory.materials) if (id.startsWith(prefix)) inventory.materials.delete(id);
      if (groupedTargets.delete(operation.target)) {
        for (const [id, group] of groups) {
          group.targets = group.targets.filter(target => target !== operation.target);
          if (!group.targets.length) groups.delete(id);
        }
      }
      break;
    }
    case 'group':
      shape(operation, 'Group', ['kind', 'id', 'name', 'targets']);
      requireValid(safeId(operation.id) && !usedGroupIds.has(operation.id) && !inventory.sourceIds.has(operation.id), 'Invalid or duplicate group ID');
      label(operation.name, 'Group name');
      array(operation.targets, 'Group targets', MAX_SOURCES);
      requireValid(operation.targets.length > 0, 'Group requires at least one source root');
      for (const target of operation.targets) {
        rootTarget(target, inventory);
        requireValid(!groupedTargets.has(target), 'Source root already belongs to a group');
        groupedTargets.add(target);
      }
      usedGroupIds.add(operation.id);
      groups.set(operation.id, {id: operation.id, name: operation.name, targets: [...operation.targets]});
      break;
    case 'ungroup': {
      shape(operation, 'Ungroup', ['kind', 'id']);
      const group = groups.get(operation.id);
      requireValid(group, 'Unknown or inactive group ID');
      for (const target of group.targets) groupedTargets.delete(target);
      groups.delete(operation.id);
      break;
    }
    default:
      throw new Error('Unknown operation kind');
  }
}

// This canonicalization is used only after schema validation and retains array order.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function canonicalBytes(value) {
  const encoded = Buffer.from(canonical(value), 'utf8');
  requireValid(encoded.length <= MAX_DOCUMENT_BYTES, 'Semantic document exceeds size limit');
  return encoded;
}

function contentRevision(value) {
  const {revision, ...content} = value;
  const bytes = canonicalBytes(content);
  requireValid(bytes.length + REVISION_FIELD_BYTES <= MAX_DOCUMENT_BYTES, 'Semantic document exceeds size limit');
  return createHash('sha256').update(bytes).digest('hex');
}

function inspectDocument(doc, checkRevision = true) {
  shape(doc, 'Document', DOCUMENT_FIELDS);
  requireValid(doc.schema === SCHEMA && doc.version === 1 && doc.units === 'm' && doc.coordinateSystem === 'gltf-y-up', 'Unsupported semantic document format');
  requireValid(safeId(doc.id), 'Invalid document ID');
  label(doc.name, 'Document name');
  description(doc.description);
  requireValid(KINDS.has(doc.kind), 'Invalid document kind');
  array(doc.sources, 'Sources', MAX_SOURCES);
  array(doc.operations, 'Operations', MAX_OPERATIONS);
  const inventory = {sourceIds: new Set(), components: new Map(), materials: new Set()};
  for (const source of doc.sources) validateSource(source, inventory);
  const groups = new Map();
  const usedGroupIds = new Set([doc.id]);
  const groupedTargets = new Set();
  for (const operation of doc.operations) validateOperation(operation, inventory, groups, usedGroupIds, groupedTargets);
  if (checkRevision) {
    requireValid(typeof doc.revision === 'string' && HASH.test(doc.revision) && doc.revision === contentRevision(doc), 'Invalid semantic document revision');
  }
  return groups;
}

function validateDocument(doc) {
  inspectDocument(doc);
  return doc;
}

function finalize(doc) {
  inspectDocument(doc, false);
  // Copy across the API boundary so editing an input object cannot alter another revision.
  return JSON.parse(canonicalBytes({...doc, revision: contentRevision(doc)}).toString('utf8'));
}

function createDocument(input) {
  shape(input, 'Create document', ['id', 'name', 'description', 'kind', 'sources']);
  return finalize({schema: SCHEMA, version: 1, ...input, units: 'm', coordinateSystem: 'gltf-y-up', operations: [], revision: ''});
}

function checkExpected(doc, expectedRevision) {
  validateDocument(doc);
  requireValid(expectedRevision === doc.revision, 'Semantic document revision mismatch');
}

function appendOperation(doc, operation, expectedRevision) {
  checkExpected(doc, expectedRevision);
  return finalize({...doc, operations: [...doc.operations, operation]});
}

function addSource(doc, source, expectedRevision) {
  checkExpected(doc, expectedRevision);
  return finalize({...doc, sources: [...doc.sources, source]});
}

function reviseDescription(doc, update, expectedRevision) {
  checkExpected(doc, expectedRevision);
  shape(update, 'Description update', [], ['name', 'description', 'kind']);
  requireValid(Object.keys(update).length > 0, 'Description update is empty');
  return finalize({...doc, ...update});
}

function forkDocument(doc, id) {
  validateDocument(doc);
  return finalize({...doc, id});
}

function encodeDocument(doc) {
  validateDocument(doc);
  return canonicalBytes(doc);
}

function decodeDocument(bytes) {
  requireValid(bytes instanceof Uint8Array && bytes.byteLength <= MAX_DOCUMENT_BYTES, 'Invalid semantic document bytes');
  let doc;
  try { doc = JSON.parse(utf8.decode(bytes)); }
  catch { throw new Error('Invalid semantic document JSON'); }
  return validateDocument(doc);
}

function getGroups(doc) {
  return [...inspectDocument(doc).values()];
}

function activeSourceIds(doc) {
  validateDocument(doc);
  const removed = new Set(doc.operations.filter(op => op.kind === 'remove-source').map(op => op.target));
  return doc.sources.filter(source => !removed.has(`${source.id}:root`)).map(source => source.id);
}

module.exports = {createDocument, validateDocument, appendOperation, addSource, reviseDescription, forkDocument, encodeDocument, decodeDocument, getGroups, activeSourceIds};
