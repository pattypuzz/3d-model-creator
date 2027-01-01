import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Document, NodeIO } from '@gltf-transform/core';
import semantic from '../lib/morphivSemantic.js';
import { inspectSource, materializeDocument } from '../lib/morphivModel.mjs';
import { MorphivWorkspace, readMorphivArchive } from '../lib/morphivWorkspace.mjs';
import { exportMorphiv } from '../lib/morphivExport.mjs';

const io = new NodeIO();
const run = promisify(execFile);
const cli = fileURLToPath(new URL('./morphiv-agent.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
const sourceInfo = { id: 'plant', name: 'Motion study', provenance: { origin: 'test-fixture' } };

async function fixture({ extreme = false, closeTimes = false } = {}) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const accessor = (type, data) => doc.createAccessor().setType(type).setArray(Float32Array.from(data)).setBuffer(buffer);
  const position = accessor('VEC3', [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const primitive = doc.createPrimitive().setAttribute('POSITION', position);
  const branch = doc.createNode('Branch').setMesh(doc.createMesh().addPrimitive(primitive));
  const morphPrimitive = doc.createPrimitive().setAttribute('POSITION', position);
  for (const delta of [0.15, 0.25]) {
    morphPrimitive.addTarget(doc.createPrimitiveTarget().setAttribute('POSITION', accessor('VEC3', [0, 0, 0, 0, 0, 0, delta, 0, 0])));
  }
  const petals = doc.createNode('Petals').setMesh(doc.createMesh().addPrimitive(morphPrimitive).setWeights([0, 0]));
  const scene = doc.createScene().addChild(branch).addChild(petals);
  doc.getRoot().setDefaultScene(scene);
  const input = accessor('SCALAR', closeTimes ? [1, 1 + 2**-23, 1 + 2**-22] : [0.25, 1, 2]);
  const tangentScale = closeTimes ? 1e6 : 1;
  const translation = accessor('VEC3', [
    0, 0, 0,   1, 0, 0,   extreme ? 3e38 : 4*tangentScale, 2*tangentScale, 0,
    tangentScale, tangentScale, 0,   2, 3, 0,   -tangentScale, 2*tangentScale, 0,
    3*tangentScale, 2*tangentScale, 0,   4, 1, 0,   0, 0, 0,
  ]);
  const rotation = accessor('VEC4', [0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1]);
  const stepInput = accessor('SCALAR', [-0, 0.5]);
  const scale = accessor('VEC3', [1, 1, 1, 2, 1, 1]);
  // Morph-weight cubic data is packed in scalar accessors with two values per
  // keyframe group, so tangent scaling cannot operate on single scalars as keys.
  const weights = accessor('SCALAR', [0, 0, 0.2, 0.1, 0.4, 0.2, 0.1, 0.2, 0.5, 0.6, -0.2, 0.2, 0.3, -0.2, 0.8, 0.3, 0, 0]);
  function channel(clip, target, targetPath, interpolation, keys, values) {
    const sampler = doc.createAnimationSampler().setInterpolation(interpolation).setInput(keys).setOutput(values);
    clip.addSampler(sampler).addChannel(doc.createAnimationChannel().setTargetNode(target).setTargetPath(targetPath).setSampler(sampler));
  }
  const clip = doc.createAnimation('Sway');
  channel(clip, branch, 'translation', 'CUBICSPLINE', input, translation);
  channel(clip, branch, 'rotation', 'LINEAR', input, rotation);
  channel(clip, branch, 'scale', 'STEP', stepInput, scale);
  channel(clip, petals, 'weights', 'CUBICSPLINE', input, weights);
  // These clips share accessors with the edited clip. A retime must isolate its
  // timelines and tangents without mutating these channels or the source buffer.
  const other = doc.createAnimation('Shared motion');
  channel(other, branch, 'translation', 'CUBICSPLINE', input, translation);
  channel(other, branch, 'rotation', 'LINEAR', input, rotation);
  channel(doc.createAnimation('Constant'), branch, 'scale', 'STEP', accessor('SCALAR', [0]), accessor('VEC3', [1, 1, 1]));
  return Buffer.from(await io.writeBinary(doc));
}

async function createDocument(bytes) {
  const source = await inspectSource(bytes, sourceInfo);
  return semantic.createDocument({ id: 'garden', name: 'Garden', description: '', kind: 'scene', sources: [source] });
}

function edit(doc, ...operations) {
  for (const operation of operations) doc = semantic.appendOperation(doc, operation, doc.revision);
  return doc;
}

function clipSnapshot(animation) {
  return animation.listChannels().map(channel => {
    const sampler = channel.getSampler();
    return { target: channel.getTargetNode().getExtras().morphivComponentId, path: channel.getTargetPath(),
      interpolation: sampler.getInterpolation(), times: [...sampler.getInput().getArray()], values: [...sampler.getOutput().getArray()] };
  });
}

function sampleCubic(channel, width, segment, u, component) {
  const { times, values } = channel;
  const at = (key, slot) => values[(key * 3 + slot) * width + component];
  const dt = times[segment + 1] - times[segment];
  return (2*u**3 - 3*u**2 + 1)*at(segment, 1) + dt*(u**3 - 2*u**2 + u)*at(segment, 2) +
    (-2*u**3 + 3*u**2)*at(segment + 1, 1) + dt*(u**3 - u**2)*at(segment + 1, 0);
}

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'morphiv-animation-authoring-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('clip and channel IDs are source-bound, typed, and inactive after source removal', async () => {
  const bytes = await fixture();
  const doc = await createDocument(bytes);
  assert.deepEqual(doc.sources[0].animations.map(clip => [clip.id, clip.name, clip.durationSeconds]), [
    ['plant:a0','Sway',2], ['plant:a1','Shared motion',2], ['plant:a2','Constant',0],
  ]);
  assert.deepEqual(doc.sources[0].animations[0].channels.map(channel => [channel.target, channel.path, channel.interpolation, channel.keyframes]), [
    ['plant:n0','translation','CUBICSPLINE',3], ['plant:n0','rotation','LINEAR',3],
    ['plant:n0','scale','STEP',2], ['plant:n1','weights','CUBICSPLINE',3],
  ]);
  assert.deepEqual(semantic.decodeDocument(semantic.encodeDocument(doc)), doc);
  assert.throws(() => edit(doc, { kind: 'set-animation-duration', target: 'plant:a2', seconds: 1 }), /zero-duration/);
  assert.throws(() => edit(doc, { kind: 'set-animation-duration', target: 'plant:a99', seconds: 4 }), /Invalid animation target/);
  assert.throws(() => edit(doc, { kind: 'set-animation-duration', target: 'plant:a0', seconds: 0 }), /finite number/);
  const removed = edit(doc, { kind: 'remove-source', target: 'plant:root' });
  assert.throws(() => edit(removed, { kind: 'rename', target: 'plant:a0', name: 'Orphan' }), /Invalid rename target/);
  const tampered = structuredClone(doc.sources[0]);
  tampered.animations[0].channels[0].target = 'plant:n1';
  const changed = semantic.createDocument({ id: doc.id, name: doc.name, description: doc.description, kind: doc.kind, sources: [tampered] });
  await assert.rejects(materializeDocument(changed, () => bytes), /Animation inventory mismatch/);
});

test('retime preserves linear, step, cubic and packed morph curves, shared accessors and geometry', async () => {
  const bytes = await fixture();
  const doc = await createDocument(bytes);
  const originalBytes = Buffer.from(bytes);
  const original = await materializeDocument(doc, () => bytes);
  const updated = edit(doc, { kind: 'rename', target: 'plant:a0', name: 'Slow motion' },
    { kind: 'set-animation-duration', target: 'plant:a0', seconds: 4 });
  const revised = await materializeDocument(updated, () => bytes);
  assert.deepEqual(bytes, originalBytes);
  assert.deepEqual(revised.bounds, original.bounds);
  assert.deepEqual(revised.components, original.components);
  assert.equal(revised.animations[0].name, 'Slow motion');
  assert.equal(revised.animations[0].durationSeconds, 4);
  assert.equal(revised.animations[0].channels[0].startSeconds, 0.5);
  assert.equal(revised.animations[0].channels[2].endSeconds, 1);
  const beforeDoc = await io.readBinary(original.bytes);
  const afterDoc = await io.readBinary(revised.bytes);
  const before = beforeDoc.getRoot().listAnimations();
  const after = afterDoc.getRoot().listAnimations();
  const old = clipSnapshot(before[0]);
  const changed = clipSnapshot(after[0]);
  assert.equal(after[0].getName(), 'Slow motion');
  assert.deepEqual(clipSnapshot(after[1]), clipSnapshot(before[1]));
  assert.deepEqual(clipSnapshot(after[2]), clipSnapshot(before[2]));
  for (let i = 0; i < old.length; i++) {
    assert.deepEqual(changed[i], { ...old[i], times: old[i].times.map(time => time * 2), values: changed[i].values });
    if (old[i].interpolation !== 'CUBICSPLINE') {
      assert.deepEqual(changed[i].values, old[i].values);
      continue;
    }
    const width = old[i].path === 'weights' ? 2 : 3;
    assert.deepEqual(changed[i].values, old[i].values.map((value, index) => Math.floor(index / width) % 3 === 1 ? value : value / 2));
    for (let segment = 0; segment < old[i].times.length - 1; segment++) {
      for (const u of [0.2, 0.5, 0.8]) {
        for (let component = 0; component < width; component++) {
          close(sampleCubic(changed[i], width, segment, u, component), sampleCubic(old[i], width, segment, u, component));
        }
      }
    }
    // A timestamp-only retime would fail the independent Hermite curve check.
    const naive = { ...changed[i], values: old[i].values };
    assert.ok(Math.abs(sampleCubic(naive, width, 0, 0.5, 0) - sampleCubic(old[i], width, 0, 0.5, 0)) > 0.001);
  }
  const restoredTiming = await materializeDocument(edit(updated, { kind: 'set-animation-duration', target: 'plant:a0', seconds: 2 }), () => bytes);
  const again = (await io.readBinary(restoredTiming.bytes)).getRoot().listAnimations();
  assert.deepEqual(clipSnapshot(again[0]), old);
  for (let i = 0; i < beforeDoc.getRoot().listMeshes().length; i++) {
    const beforePrimitive = beforeDoc.getRoot().listMeshes()[i].listPrimitives()[0];
    const afterPrimitive = afterDoc.getRoot().listMeshes()[i].listPrimitives()[0];
    assert.deepEqual(afterPrimitive.getAttribute('POSITION').getArray(), beforePrimitive.getAttribute('POSITION').getArray());
    assert.deepEqual(afterPrimitive.listTargets().map(target => target.getAttribute('POSITION').getArray()),
      beforePrimitive.listTargets().map(target => target.getAttribute('POSITION').getArray()));
  }
});

test('cubic curve uses represented Float32 segment ratios when tightly spaced keys round unevenly', async () => {
  const bytes = await fixture({ closeTimes: true });
  const doc = await createDocument(bytes);
  const original = await materializeDocument(doc, () => bytes);
  const edited = await materializeDocument(edit(doc, { kind: 'set-animation-duration', target: 'plant:a0', seconds: 3 }), () => bytes);
  const read = async data => clipSnapshot((await io.readBinary(data)).getRoot().listAnimations()[0])[0];
  const before = await read(original.bytes);
  const after = await read(edited.bytes);
  const ratio = 3 / before.times[2];
  const naive = { ...after, values: before.values.map((value, index) => Math.floor(index / 3) % 3 === 1 ? value : value / ratio) };
  let naiveError = 0;
  for (let segment = 0; segment < 2; segment++) {
    for (const u of [0.2, 0.5, 0.8]) {
      const expected = sampleCubic(before, 3, segment, u, 0);
      close(sampleCubic(after, 3, segment, u, 0), expected);
      naiveError = Math.max(naiveError, Math.abs(sampleCubic(naive, 3, segment, u, 0) - expected));
    }
  }
  assert.ok(naiveError > 0.001);
});

test('animation edits are atomic, undoable, archived exactly, and exported as standard GLB', async t => {
  const directory = await temporary(t);
  const workspace = new MorphivWorkspace(path.join(directory, 'workspace'));
  const created = await workspace.create();
  const bytes = await fixture({ extreme: true });
  const added = await workspace.add(created.document.id, created.document.revision, bytes, { name: 'Plant' });
  const id = added.document.id;
  const target = added.preview.animations[0].id;
  // Compressing the very large cubic derivative into a short duration would
  // overflow Float32. The preceding rename must also remain uncommitted.
  await assert.rejects(workspace.applyPlan(id, added.document.revision, [
    { kind: 'rename', target, name: 'Uncommitted rename' },
    { kind: 'set-animation-duration', target, seconds: 0.000001 },
  ]), /spline tangents exceed Float32 precision/);
  assert.equal((await workspace.open(id)).document.revision, added.document.revision);
  const changed = await workspace.applyPlan(id, added.document.revision, [
    { kind: 'rename', target, name: 'Slow' }, { kind: 'set-animation-duration', target, seconds: 4 },
  ]);
  const undone = await workspace.moveHistory(id, changed.document.revision, -1);
  assert.deepEqual(undone.preview.bytes, added.preview.bytes);
  const redone = await workspace.moveHistory(id, undone.document.revision, 1);
  assert.deepEqual(redone.preview.bytes, changed.preview.bytes);
  const archivePath = path.join(directory, 'animation.morphiv');
  await workspace.save(id, redone.document.revision, archivePath);
  const archive = await readMorphivArchive(archivePath);
  assert.equal(archive.document.revision, redone.document.revision);
  assert.deepEqual(archive.preview.bytes, Buffer.from(redone.preview.bytes));
  assert.deepEqual(archive.sources.get(archive.document.sources[0].id), bytes);
  const snapshot = await workspace.snapshot(id, redone.document.revision);
  const exported = await exportMorphiv(snapshot, directory, 'glb');
  const standard = await fs.readFile(exported.path);
  const reimport = await inspectSource(standard, sourceInfo);
  assert.deepEqual(reimport.animations.map(clip => [clip.name, clip.durationSeconds]), [['Slow',4],['Shared motion',2],['Constant',0]]);
  await assert.rejects(exportMorphiv(snapshot, directory, 'usdz'), /Static AR export requires triangle meshes/);
});

const legacyArchive = process.env.MORPHIV_LEGACY_HINGE_ARCHIVE ?? fileURLToPath(new URL('./fixtures/morphiv-replay/legacy-hinge.morphiv', import.meta.url));
test('the original archived Blender hinge opens byte-exact and the CLI edits its existing clip', async t => {
  const directory = await temporary(t);
  const before = await readMorphivArchive(legacyArchive);
  assert.equal(before.compatibility.replayVerified,true);
  assert.equal(before.document.revision, '22d36286cc7e3d08f3f577ae6771422002920a2de9ce3c3e284c94ae39470f7a');
  assert.equal(sha(before.preview.bytes), '4634a8ca1f0944f3cb9cd079dc1621801210da8f740158512dd83e404f5681ca');
  assert.equal(Object.hasOwn(before.document.sources[0], 'animations'), false);
  const inspect = JSON.parse((await run(process.execPath, [cli, 'inspect', legacyArchive])).stdout);
  const clip = inspect.animations[0];
  assert.equal(clip.id, 'animated-hinge:a0');
  assert.equal(clip.name, 'OpenClose');
  const planPath = path.join(directory, 'plan.json');
  await fs.writeFile(planPath, JSON.stringify({ expectedRevision: inspect.document.revision, operations: [
    { kind: 'rename', target: clip.id, name: 'Slower hinge' },
    { kind: 'set-animation-duration', target: clip.id, seconds: clip.durationSeconds * 2 },
  ] }));
  const output = path.join(directory, 'edited.morphiv');
  await run(process.execPath, [cli, 'apply', legacyArchive, planPath, output]);
  const after = await readMorphivArchive(output);
  assert.deepEqual(after.sources.get('animated-hinge'), before.sources.get('animated-hinge'));
  assert.equal(sha(after.sources.get('animated-hinge')), 'e3ad131c6cfb1f65da48063357b42f19b7a072e8cb5dca31401af81158a1a55a');
  assert.equal(after.document.sources[0].animations[0].id, clip.id);
  assert.equal(after.preview.animations[0].durationSeconds, clip.durationSeconds * 2);
  const originalClip = (await io.readBinary(before.preview.bytes)).getRoot().listAnimations()[0];
  const editedClip = (await io.readBinary(after.preview.bytes)).getRoot().listAnimations()[0];
  assert.equal(editedClip.getName(), 'Slower hinge');
  assert.deepEqual(clipSnapshot(editedClip), clipSnapshot(originalClip).map(channel => ({ ...channel, times: channel.times.map(time => time * 2) })));
  assert.equal((await readMorphivArchive(legacyArchive)).document.revision, before.document.revision);
  // Confirm the same legacy migration occurs in the desktop workspace and undo
  // restores the original semantic digest and exact archived master.
  const workspace = new MorphivWorkspace(path.join(directory, 'workspace'));
  const opened = await workspace.importArchive(legacyArchive);
  const changed = await workspace.apply(opened.document.id, opened.document.revision,
    { kind: 'set-animation-duration', target: clip.id, seconds: clip.durationSeconds * 2 });
  assert.equal(changed.document.sources[0].animations[0].id, clip.id);
  const undone = await workspace.moveHistory(changed.document.id, changed.document.revision, -1);
  assert.equal(undone.document.revision, before.document.revision);
  assert.deepEqual(Buffer.from(undone.preview.bytes), before.preview.bytes);
});
