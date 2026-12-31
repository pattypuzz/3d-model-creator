'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {
  createDocument, validateDocument, appendOperation, addSource,
  reviseDescription, encodeDocument, decodeDocument, getGroups, activeSourceIds
} = require('../lib/morphivSemantic');

function source(id = 'oak') {
  return {
    id, name: 'Imported tree', sha256: 'a'.repeat(64),
    provenance: {sourceType: 'local-import', scientificAgeStatus: 'unverified', ownerVisualHold: true},
    components: [
      {id: `${id}:root`, name: 'Imported tree', parentId: null, nodeIndex: null, mesh: false},
      {id: `${id}:n0`, name: 'Trunk', parentId: `${id}:root`, nodeIndex: 0, mesh: true},
      {id: `${id}:n1`, name: 'Crown', parentId: `${id}:n0`, nodeIndex: 1, mesh: false},
      {id: `${id}:n2`, name: 'Leaves', parentId: `${id}:n1`, nodeIndex: 2, mesh: true}
    ],
    materials: [{id: `${id}:m0`, index: 0, name: 'Bark'}]
  };
}

function input(sources = [source()]) {
  return {id: 'document1', name: 'Oak', description: 'Owner description', kind: 'plant', sources};
}

function append(doc, operation) {
  return appendOperation(doc, operation, doc.revision);
}

function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).reverse().map(key => [key, reverseKeys(value[key])]));
  }
  return value;
}

function resign(doc) {
  const {revision, ...content} = doc;
  return {
    ...content,
    revision: createHash('sha256').update(JSON.stringify(content)).digest('hex')
  };
}

test('semantic document is deterministic, byte canonical and binds the exact source hash', () => {
  const firstInput = input();
  const original = createDocument(firstInput);
  const equivalent = createDocument(reverseKeys(input()));
  assert.equal(original.schema, 'morphiv-semantic-v1');
  assert.equal(original.units, 'm');
  assert.equal(original.coordinateSystem, 'gltf-y-up');
  assert.equal(original.revision, equivalent.revision);
  assert.equal(validateDocument(original), original);
  assert.deepEqual(encodeDocument(original), encodeDocument(equivalent));
  assert.deepEqual(decodeDocument(encodeDocument(original)), original);
  // Key order is independent of the content revision when reading JSON.
  assert.deepEqual(decodeDocument(Buffer.from(JSON.stringify(reverseKeys(original)))), original);
  assert.equal(resign(original).revision, original.revision);
  firstInput.sources[0].sha256 = 'b'.repeat(64);
  firstInput.sources[0].provenance.scientificAgeStatus = 'claimed';
  assert.equal(original.sources[0].sha256, 'a'.repeat(64));
  assert.equal(original.sources[0].provenance.scientificAgeStatus, 'unverified');
  assert.notEqual(createDocument(firstInput).revision, original.revision);
});

test('all typed operations, metadata updates and sources retain the prior revision', () => {
  const original = createDocument(input());
  const ops = [
    {kind: 'set-transform', target: 'oak:root', translation: [2, 0, -1], rotation: [0, 0, 0, 1], scale: [1, 1, 1]},
    {kind: 'set-height', target: 'oak:root', meters: 2.5},
    {kind: 'bend', target: 'oak:n0', axis: 'z', amount: 0.3},
    {kind: 'sculpt', target: 'oak:n2', center: [0, 1, 0], radius: 0.2, strength: -0.05},
    {kind: 'uv-transform', target: 'oak:n2', offset: [0.1, 0.25], scale: [-2, 1]},
    {kind: 'material', target: 'oak:m0', color: [0.2, 0.3, 0.1, 1], roughness: 0.8, metallic: 0},
    {kind: 'rename', target: 'oak:n0', name: 'Main trunk'},
    {kind: 'rename', target: 'oak:m0', name: 'Trunk material'}
  ];
  const edited = ops.reduce(append, original);
  assert.deepEqual(edited.operations, ops);
  assert.deepEqual(edited.sources, original.sources);
  assert.equal(original.operations.length, 0);
  assert.notEqual(edited.revision, original.revision);
  const added = addSource(edited, source('oak2'), edited.revision);
  assert.equal(added.sources.length, 2);
  assert.deepEqual(added.sources[0], edited.sources[0]);
  assert.equal(added.sources[0].sha256, added.sources[1].sha256);
  const updated = reviseDescription(added, {name: 'Oak pair', kind: 'scene'}, added.revision);
  assert.equal(updated.description, original.description);
  assert.equal(updated.name, 'Oak pair');
  assert.equal(updated.kind, 'scene');
  assert.deepEqual(updated.sources, added.sources);
  assert.deepEqual(updated.operations, edited.operations);
  ops[0].translation[0] = 100;
  assert.equal(updated.operations[0].translation[0], 2);
  assert.deepEqual(decodeDocument(encodeDocument(updated)), updated);
  assert.throws(() => appendOperation(edited, ops[0], original.revision), /revision mismatch/);
  assert.throws(() => appendOperation(edited, ops[0]), /revision mismatch/);
  assert.throws(() => addSource(edited, source('oak2'), original.revision), /revision mismatch/);
  assert.throws(() => reviseDescription(edited, {name: 'stale'}, original.revision), /revision mismatch/);
  assert.throws(() => addSource(edited, source(), edited.revision), /duplicate source/);
  assert.throws(() => reviseDescription(edited, {sources: []}, edited.revision), /unknown field/);
});

test('semantic grouping resolves current groups with unique roots and group identities', () => {
  const original = createDocument(input([source('oak'), source('maple'), source('birch')]));
  const group = {kind: 'group', id: 'grove', name: 'Grove', targets: ['oak:root', 'maple:root']};
  const grouped = append(original, group);
  assert.deepEqual(getGroups(grouped), [{id: 'grove', name: 'Grove', targets: ['oak:root', 'maple:root']}]);
  assert.deepEqual(getGroups(original), []);
  assert.throws(() => append(grouped, {...group, id: 'other'}), /already belongs/);
  assert.throws(() => append(original, {...group, targets: ['oak:root', 'oak:root']}), /already belongs/);
  assert.throws(() => append(original, {...group, targets: ['oak:n0']}), /source root/);
  assert.throws(() => append(original, {...group, id: 'oak'}), /duplicate group/);
  const ungrouped = append(grouped, {kind: 'ungroup', id: 'grove'});
  assert.deepEqual(getGroups(ungrouped), []);
  assert.throws(() => append(ungrouped, {kind: 'ungroup', id: 'grove'}), /inactive group/);
  assert.throws(() => append(ungrouped, group), /duplicate group/);
  const regrouped = append(ungrouped, {...group, id: 'grove2', targets: ['oak:root', 'birch:root']});
  assert.deepEqual(getGroups(regrouped), [{id: 'grove2', name: 'Grove', targets: ['oak:root', 'birch:root']}]);
});

test('source removal deactivates its parts and group membership without discarding provenance', () => {
  const original = createDocument(input([source('oak'),source('maple')]));
  const grouped = append(original,{kind:'group',id:'pair',name:'Pair',targets:['oak:root','maple:root']});
  const removed = append(grouped,{kind:'remove-source',target:'oak:root'});
  assert.deepEqual(removed.sources,original.sources);
  assert.deepEqual(activeSourceIds(removed),['maple']);
  assert.deepEqual(getGroups(removed),[{id:'pair',name:'Pair',targets:['maple:root']}]);
  assert.throws(() => append(removed,{kind:'remove-source',target:'oak:root'}),/source root/);
  assert.throws(() => append(removed,{kind:'material',target:'oak:m0',roughness:0.1}),/material target/);
  const empty = append(removed,{kind:'remove-source',target:'maple:root'});
  assert.deepEqual(getGroups(empty),[]);
  assert.deepEqual(activeSourceIds(empty),[]);
});

test('closed operation vocabulary rejects invalid quantities, fields and targets', () => {
  const original = createDocument(input());
  const invalid = [
    {kind: 'arbitrary', target: 'oak:root'},
    {kind: 'set-height', target: 'oak:n0', meters: 3},
    {kind: 'set-height', target: 'oak:root', meters: 0},
    {kind: 'set-transform', target: 'oak:root', rotation: [0, 0, 0, 2]},
    {kind: 'set-transform', target: 'oak:root', rotation: [0, 0, 0, 0.5]},
    {kind: 'set-transform', target: 'oak:root', scale: [1, 0, 1]},
    {kind: 'set-transform', target: 'oak:root'},
    {kind: 'set-transform', target: 'oak:root', translation: [1, , 3]},
    {kind: 'set-transform', target: 'oak:root', translation: [1, Infinity, 3]},
    {kind: 'set-transform', target: 'oak:m0', scale: [1, 1, 1]},
    {kind: 'bend', target: 'oak:root', amount: 1, axis: 'x'},
    {kind: 'bend', target: 'oak:n1', amount: 1, axis: 'x'},
    {kind: 'bend', target: 'oak:n0', amount: 1, axis: 'y'},
    {kind: 'bend', target: 'oak:n0', amount: 1001, axis: 'z'},
    {kind: 'sculpt', target: 'oak:n0', center: [0, 1, 0], radius: -1, strength: 1},
    {kind: 'uv-transform', target: 'oak:n0', offset: [0, 0], scale: [1, 0]},
    {kind: 'material', target: 'oak:m0', roughness: 2},
    {kind: 'material', target: 'oak:m0', color: [1, 0, 0]},
    {kind: 'material', target: 'oak:m0'},
    {kind: 'material', target: 'oak:n0', metallic: 0},
    {kind: 'rename', target: 'missing:root', name: 'X'},
    {kind: 'rename', target: 'oak:n0', name: '   '},
    {kind: 'rename', target: 'oak:n0', name: 'X', extra: true},
    JSON.parse('{"kind":"rename","target":"oak:n0","name":"X","__proto__":{"polluted":true}}')
  ];
  for (const operation of invalid) assert.throws(() => append(original, operation), operation.kind);
  assert.equal(original.operations.length, 0);
  assert.equal({}.polluted, undefined);
});

test('source inventory must be internally valid and digest catches changed semantic bytes', () => {
  const original = createDocument(input());
  for (const corrupt of [
    source => {source.sha256 = 'not-a-hash';},
    source => {source.components.shift();},
    source => {source.components[0].mesh = true;},
    source => {source.components[1].parentId = 'other:root';},
    source => {source.components[1].parentId = 'oak:n2';},
    source => {source.components.push(source.components[1]);},
    source => {source.materials[0].id = 'oak:m1';},
    source => {source.provenance.scientificAgeStatus = {status: 'claimed'};},
    source => {source.provenance.constructor = 'unsafe';}
  ]) {
    const invalid = source();
    corrupt(invalid);
    assert.throws(() => createDocument(input([invalid])));
  }
  const tampered = structuredClone(original);
  tampered.sources[0].sha256 = 'b'.repeat(64);
  assert.throws(() => validateDocument(tampered), /revision/);
  assert.throws(() => decodeDocument(Buffer.from(JSON.stringify(tampered))), /revision/);
  assert.throws(() => decodeDocument(Buffer.from([0xff])), /JSON/);
  assert.throws(() => decodeDocument(Buffer.from('{"bad":')));
  assert.throws(() => validateDocument({...original, stray: 1}), /unknown field/);
  const unsafe = JSON.parse(JSON.stringify(original));
  Object.defineProperty(unsafe.sources[0], 'name', {enumerable: true, get() {throw new Error('unexpected getter');}});
  assert.throws(() => validateDocument(unsafe), /invalid property/);
});
