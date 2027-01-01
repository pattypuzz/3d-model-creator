import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Document, NodeIO } from '@gltf-transform/core';
import sharp from 'sharp';
import { MorphivWorkspace, readMorphivArchive, readModelFile, writeMorphivArchive } from '../lib/morphivWorkspace.mjs';
import { exportMorphiv } from '../lib/morphivExport.mjs';
import prototype from '../lib/assetPrototype.js';
import semantic from '../lib/morphivSemantic.js';
import enhancement from '../lib/plantEnhancement.js';
import { inspectSource } from '../lib/morphivModel.mjs';
import dimensions from '../lib/generationDimensions.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);
const cli = fileURLToPath(new URL('./morphiv-agent.mjs',import.meta.url));

test('explicit generation dimensions fit a new source atomically while retaining its original bytes', async t => {
  const target = dimensions.requestedDimensions('One garden stone, width: 65 cm, height: 9 cm, depth: 42 cm.');
  assert.deepEqual(target, [.65,.09,.42]);
  assert.equal(dimensions.requestedDimensions('65 × 9 × 42 cm'), null);
  assert.equal(dimensions.requestedDimensions('width: 65 cm to 80 cm, height: 9 cm, depth: 42 cm'), null);
  assert.equal(dimensions.requestedDimensions('width: 2 ft 6 in, height: 1 ft 4 in, depth: 10 in'), null);
  assert.equal(dimensions.requestedDimensions('width: 65 cm ± 5 cm, height: 9 cm, depth: 42 cm'), null);
  assert.equal(dimensions.requestedDimensions('width: 65 cm, width: 80 cm, height: 9 cm, depth: 42 cm'), null);
  assert.equal(dimensions.generatedModelName('Weathered garden stepping stone. Add chipped edges and fine detail.'), 'Weathered garden stepping stone');
  assert.equal(dimensions.generatedModelName('A 0.65 m stepping stone. Add a rough surface.'), 'A 0.65 m stepping stone');
  assert.equal(dimensions.generatedModelName('!'), 'Generated object');
  const wholeWordLimit = ('rough stone '.repeat(6)).trimEnd() + 's';
  assert.equal(wholeWordLimit.length, 72);
  assert.equal(dimensions.generatedModelName(`${wholeWordLimit} extra detail`), wholeWordLimit);
  assert.equal(dimensions.generatedModelName('x'.repeat(80)), 'Generated object');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'morphiv-generation-fit-'));
  t.after(() => fs.rm(directory,{recursive:true,force:true}));
  const workspace = new MorphivWorkspace(path.join(directory,'projects'));
  const initial = await workspace.create({name:'Dimension test'});
  const bytes = await fixture(-1);
  const added = await workspace.add(initial.document.id, initial.document.revision, bytes, {name:'Stone',fitDimensions:target,provenance:{requestedDimensionsM:target.join(',')}});
  assert.equal(added.document.sources[0].sha256,sha(bytes));
  assert.equal(added.document.operations.at(-1).kind,'set-transform');
  for (let axis=0;axis<3;axis++) assert.ok(Math.abs(added.preview.bounds.size[axis]-target[axis])<1e-6);
  assert.ok(Math.abs(added.preview.bounds.min[1])<1e-6);
  assert.ok(Math.abs(added.preview.bounds.max[1]-target[1])<1e-6);
  const reopened = await workspace.open(initial.document.id);
  assert.deepEqual(reopened.preview.bounds,added.preview.bounds);
  const undone = await workspace.moveHistory(initial.document.id,reopened.document.revision,-1);
  assert.equal(undone.document.sources.length,0);
});
async function fixture(yOffset = 0) {
  const doc = new Document(), buffer = doc.createBuffer();
  const pos = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0,yOffset,0, 1,yOffset,0, 0,2+yOffset,0, 0,yOffset,1])).setBuffer(buffer);
  const indices = doc.createAccessor().setType('SCALAR').setArray(new Uint16Array([0,1,2, 0,3,1, 0,2,3, 1,3,2])).setBuffer(buffer);
  const material = doc.createMaterial('Stone').setBaseColorFactor([0.5,0.6,0.4,1]);
  const mesh = doc.createMesh('Object').addPrimitive(doc.createPrimitive().setAttribute('POSITION',pos).setIndices(indices).setMaterial(material));
  const node = doc.createNode('Stone').setMesh(mesh);
  const scene = doc.createScene().addChild(node);
  doc.getRoot().setDefaultScene(scene);
  return Buffer.from(await new NodeIO().writeBinary(doc));
}

async function workspaceFixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'morphiv-workspace-test-'));
  t.after(() => fs.rm(directory,{recursive:true,force:true}));
  const workspace = new MorphivWorkspace(path.join(directory,'projects'));
  const source = await fixture();
  const created = await workspace.create({ name:'Untitled model', description:'A stone', kind:'other' });
  const added = await workspace.add(created.document.id, created.document.revision, source, {name:'Fixture stone',provenance:{origin:'fixture',objectKind:'hardscape'}});
  return { directory, workspace, source, created, added };
}

test('source-bound scene edits, undo/redo, atomic AI plans, reopen and immutable source', async t => {
  const { workspace, source, created, added } = await workspaceFixture(t);
  const id = created.document.id, sourceId = added.document.sources[0].id;
  assert.equal(added.document.name,'Fixture stone');
  assert.equal(added.document.kind,'hardscape');
  assert.equal(added.document.sources[0].sha256,sha(source));
  assert.equal(added.preview.bounds.size[1],2);
  const changed = await workspace.applyPlan(id,added.document.revision,[
    {kind:'set-height',target:`${sourceId}:root`,meters:4},
    {kind:'material',target:`${sourceId}:m0`,roughness:0.25},
    {kind:'rename',target:`${sourceId}:n0`,name:'Stone column'},
  ]);
  assert.equal(changed.preview.bounds.size[1],4);
  assert.equal(changed.preview.materials[0].roughness,0.25);
  assert.equal(changed.preview.components.find(item=>item.id===`${sourceId}:n0`).name,'Stone column');
  assert.equal(changed.document.operations.length,3);
  const reopened = await workspace.open(id);
  assert.equal(reopened.document.revision,changed.document.revision);
  assert.deepEqual(reopened.preview.bytes,changed.preview.bytes);
  await assert.rejects(workspace.apply(id,added.document.revision,{kind:'set-height',target:`${sourceId}:root`,meters:3}),/revision|changed/i);
  await assert.rejects(workspace.applyPlan(id,changed.document.revision,[{kind:'set-height',target:`${sourceId}:root`,meters:3},{kind:'unknown'}]));
  assert.equal((await workspace.open(id)).document.revision,changed.document.revision);
  const undone = await workspace.moveHistory(id,changed.document.revision,-1);
  assert.equal(undone.document.revision,added.document.revision);
  const redone = await workspace.moveHistory(id,undone.document.revision,1);
  assert.equal(redone.document.revision,changed.document.revision);
  assert.equal(redone.canRedo,false);
  const [a,b] = await Promise.allSettled([
    workspace.revise(id,redone.document.revision,{name:'First edit'}),
    workspace.revise(id,redone.document.revision,{name:'Conflicting edit'}),
  ]);
  assert.equal(a.status,'fulfilled'); assert.equal(b.status,'rejected');
  assert.equal((await workspace.list())[0].name,'First edit');
});

test('archive contains canonical AI-readable document, exact source and actual edited master; reopening reconstructs revision', async t => {
  const { directory, workspace, source, added } = await workspaceFixture(t);
  const id = added.document.id, sourceId = added.document.sources[0].id;
  const edited = await workspace.apply(id,added.document.revision,{kind:'set-transform',target:`${sourceId}:root`,translation:[2,0,0]});
  const destination = path.join(directory,'model.morphiv');
  const receipt = await workspace.save(id,edited.document.revision,destination);
  assert.equal(receipt.representationCount,3);
  assert.deepEqual(prototype.restoreRepresentation(destination,`source-${sourceId}`),source);
  assert.deepEqual(prototype.restoreRepresentation(destination,'master'),Buffer.from(edited.preview.bytes));
  const semantic = JSON.parse(prototype.restoreRepresentation(destination,'semantic'));
  assert.equal(semantic.revision,edited.document.revision);
  const imported = await readMorphivArchive(destination);
  assert.equal(imported.document.revision,edited.document.revision);
  assert.deepEqual(imported.preview.bytes,Buffer.from(edited.preview.bytes));
  await assert.rejects(workspace.save(id,edited.document.revision,destination),/exist/i);
  const other = new MorphivWorkspace(path.join(directory,'new-projects'));
  const adopted = await other.importArchive(destination);
  assert.equal(adopted.document.revision,edited.document.revision);
  const reopened = await other.open(id);
  assert.deepEqual(reopened.preview.bytes,edited.preview.bytes);
  const newer = await workspace.apply(id,edited.document.revision,{kind:'set-transform',target:`${sourceId}:root`,translation:[3,0,0]});
  const nextArchive = path.join(directory,'agent-edited.morphiv');
  await workspace.save(id,newer.document.revision,nextArchive);
  const fork = await other.importArchive(nextArchive);
  assert.notEqual(fork.document.id,id);
  assert.equal(fork.document.sources[0].id,sourceId);
  assert.deepEqual(fork.preview.bytes,newer.preview.bytes);
  assert.equal((await other.open(id)).document.revision,edited.document.revision);
  const invalidDestination = path.join(directory,'failed.morphiv');
  await assert.rejects(writeMorphivArchive(invalidDestination,edited.document,() => source,{bytes:Buffer.from('not a GLB')}));
  await assert.rejects(fs.lstat(invalidDestination),{code:'ENOENT'});
  assert.ok(!(await fs.readdir(directory)).some(name => name.startsWith('.morphiv-partial-')));
});

test('actual multi-source grouping and GLB/PNG output are tied to the current revision', async t => {
  const { directory, workspace, source, added } = await workspaceFixture(t);
  const id = added.document.id, added2 = await workspace.add(id,added.document.revision,source,{name:'Another object',provenance:{origin:'fixture'}});
  const roots = added2.document.sources.map(item=>`${item.id}:root`);
  const grouped = await workspace.applyPlan(id,added2.document.revision,[{kind:'group',id:'pair',name:'A pair',targets:roots},{kind:'set-transform',target:roots[1],translation:[4,0,0]}]);
  assert.equal(grouped.document.sources.length,2);
  assert.equal(grouped.preview.bounds.size[0],5);
  const snapshot = await workspace.snapshot(id,grouped.document.revision);
  const exported = await exportMorphiv(snapshot,directory,'glb');
  const desktop = await fs.readFile(exported.path);
  assert.deepEqual(enhancement.parseGlb(desktop).remaining,enhancement.parseGlb(Buffer.from(grouped.preview.bytes)).remaining);
  assert.ok((await inspectSource(desktop,{id:'new-object',name:'Reimport',provenance:{origin:'fixture'}})).components.length > 1);
  const pixels = Buffer.alloc(16*16*4);
  for (let i=0;i<32;i++) { pixels[i*4]=100; pixels[i*4+3]=255; }
  const png = await sharp(pixels,{raw:{width:16,height:16,channels:4}}).png().toBuffer();
  const cutout = await exportMorphiv(snapshot,directory,'png',png);
  assert.deepEqual(await fs.readFile(cutout.path),png);
  assert.equal(JSON.parse(await fs.readFile(cutout.receiptPath,'utf8')).semanticRevision,grouped.document.revision);
  const opaque = await sharp({create:{width:16,height:16,channels:3,background:'white'}}).png().toBuffer();
  await assert.rejects(exportMorphiv(snapshot,directory,'png',opaque),/transparent/i);
  const file = path.join(directory,'source.glb'); await fs.writeFile(file,source);
  assert.deepEqual(await readModelFile(file),source);
  const alias = path.join(directory,'alias.glb'); await fs.symlink(file,alias);
  await assert.rejects(readModelFile(alias));
  const removed = await workspace.apply(id,grouped.document.revision,{kind:'remove-source',target:roots[1]});
  assert.equal(removed.document.sources.length,2);
  assert.equal(removed.preview.bounds.size[0],1);
  assert.ok(removed.preview.components.every(component => component.id.startsWith(roots[0].split(':')[0] + ':')));
  assert.equal((await workspace.list())[0].sourceCount,1);
  const archive = path.join(directory,'removed-object.morphiv');
  await workspace.save(id,removed.document.revision,archive);
  const restored = await readMorphivArchive(archive);
  assert.equal(restored.sources.size,2);
  const evidence = prototype.loadPrototype(archive).representations.find(rep=>rep.id==='master').evidence;
  assert.deepEqual(evidence.sourceIds,[removed.document.sources[0].id]);
  assert.deepEqual(evidence.archivedSourceIds,removed.document.sources.map(source=>source.id));
  assert.deepEqual(restored.preview.bytes,Buffer.from(removed.preview.bytes));
  const undo = await workspace.moveHistory(id,removed.document.revision,-1);
  assert.deepEqual(undo.preview.bytes,grouped.preview.bytes);
  const redo = await workspace.moveHistory(id,undo.document.revision,1);
  const empty = await workspace.apply(id,redo.document.revision,{kind:'remove-source',target:roots[0]});
  assert.equal(empty.preview.bytes,null);
  assert.equal((await workspace.list())[0].sourceCount,0);
  await assert.rejects(workspace.save(id,empty.document.revision,path.join(directory,'empty.morphiv')),/add model geometry/i);
});

test('external agent CLI creates, inspects and edits real geometry using the same revision protocol', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'morphiv-agent-cli-'));
  t.after(() => fs.rm(directory,{recursive:true,force:true}));
  const source = await fixture();
  const input = path.join(directory,'request.json'), archive = path.join(directory,'master.morphiv');
  await fs.writeFile(path.join(directory,'stone.glb'),source);
  await fs.writeFile(input,JSON.stringify({name:'Stone layout',description:'Agent-authored stone',kind:'hardscape',sources:[{id:'stone',path:'stone.glb',name:'Stone'}],operations:[{kind:'set-height',target:'stone:root',meters:3}]}));
  await run(process.execPath,[cli,'create',input,archive]);
  const {stdout} = await run(process.execPath,[cli,'inspect',archive]);
  const inspected = JSON.parse(stdout);
  assert.equal(inspected.bounds.size[1],3);
  const planPath = path.join(directory,'edit.json'), next = path.join(directory,'edited.morphiv');
  await fs.writeFile(planPath,JSON.stringify({expectedRevision:inspected.document.revision,operations:[{kind:'set-height',target:'stone:root',meters:4}]}));
  await run(process.execPath,[cli,'apply',archive,planPath,next]);
  const updated = await readMorphivArchive(next);
  assert.equal(updated.preview.bounds.size[1],4);
  assert.deepEqual(updated.sources.get('stone'),source);
  await assert.rejects(run(process.execPath,[cli,'apply',next,planPath,path.join(directory,'stale.morphiv')]),/Stale edit plan/);
  assert.equal((await readMorphivArchive(archive)).preview.bounds.size[1],3);
});

test('archive rejects conflicting semantic metadata even with valid canonical hashes and source/master bytes', async t => {
  const { directory, workspace, source, added } = await workspaceFixture(t);
  const id = added.document.id;
  const pair = await workspace.add(id, added.document.revision, source, {name:'Second object',provenance:{origin:'second-fixture'}});
  const removedId = pair.document.sources[1].id;
  const edited = await workspace.apply(id, pair.document.revision, {kind:'remove-source',target:`${removedId}:root`});
  const archive = path.join(directory,'binding-reference.morphiv');
  await workspace.save(id,edited.document.revision,archive);
  const manifest = prototype.loadPrototype(archive);
  const original = {
    assetId: manifest.assetId, name: manifest.name,
    representations: manifest.representations.map(rep => ({ ...rep, bytes: prototype.restoreRepresentation(archive,rep.id) }))
  };
  const makeArchive = (name, mutate) => {
    const input = {
      ...original,
      representations: original.representations.map(rep => ({ ...rep, evidence: structuredClone(rep.evidence) }))
    };
    const semantic = input.representations.find(rep => rep.id === 'semantic');
    const master = input.representations.find(rep => rep.id === 'master');
    const archivedSource = input.representations.find(rep => rep.id === 'source-' + removedId);
    mutate(input, semantic, master, archivedSource);
    const folder = path.join(directory,name + '.morphiv');
    prototype.createPrototype(folder,input);
    // Independently verify every regenerated manifest and byte digest first.
    const regenerated = prototype.loadPrototype(folder);
    for (const rep of regenerated.representations) {
      assert.equal(sha(prototype.restoreRepresentation(folder,rep.id)),rep.sha256);
    }
    return folder;
  };
  const cases = [
    ['manifest-name', input => { input.name = 'Conflicting name'; }],
    ['semantic-state', (_, semantic) => { semantic.state = 'source'; }],
    ['semantic-schema', (_, semantic) => { semantic.evidence.schema = 'different-schema'; }],
    ['master-state', (_, __, master) => { master.state = 'source'; }],
    ['master-units', (_, __, master) => { master.evidence.units = 'cm'; }],
    ['source-state', (_, __, ___, archivedSource) => { archivedSource.state = 'editable-master'; }],
    ['source-id', (_, __, ___, archivedSource) => { archivedSource.evidence.sourceId = 'conflicting-id'; }],
    ['source-sha', (_, __, ___, archivedSource) => { archivedSource.evidence.sourceSha256 = '0'.repeat(64); }],
    ['source-provenance', (_, __, ___, archivedSource) => { archivedSource.evidence.provenance.origin = 'conflicting-origin'; }],
    ['active-sources', (_, __, master) => { master.evidence.sourceIds.push(removedId); }],
    ['archived-sources', (_, __, master) => { master.evidence.archivedSourceIds = master.evidence.sourceIds; }],
    ['archived-sources-null', (_, __, master) => { master.evidence.archivedSourceIds = null; }]
  ];
  for (const [name, mutate] of cases) {
    const folder = makeArchive(name,mutate);
    await assert.rejects(readMorphivArchive(folder),/archive .*binding mismatch/i,name);
  }
  const assembly = makeArchive('mixed-assembly',input => {
    input.assemblies = [{ id:'mixed',units:'m',instances:[{
      id:'placement',representationId:'master',translationM:[1,0,0]
    }] }];
  });
  assert.equal(prototype.loadPrototype(assembly).assemblies.length,1);
  await assert.rejects(readMorphivArchive(assembly),/assembly or dependency metadata/i);
  const emptyAssembly = makeArchive('empty-assembly',input => { input.assemblies = []; });
  await assert.rejects(readMorphivArchive(emptyAssembly),/assembly or dependency metadata/i);
  const dependency = makeArchive('mixed-dependency',(_, __, master) => {
    master.dependencies = [{ uri:'source.glb',representationId:'source-'+removedId }];
  });
  assert.equal(prototype.loadPrototype(dependency).representations.find(rep => rep.id === 'master').dependencies.length,1);
  await assert.rejects(readMorphivArchive(dependency),/assembly or dependency metadata/i);
  const noncanonical = makeArchive('noncanonical-semantic',(_, semanticRep) => {
    const document = semantic.decodeDocument(semanticRep.bytes);
    semanticRep.bytes = Buffer.from(JSON.stringify(document,null,2)+'\n');
    assert.deepEqual(semantic.decodeDocument(semanticRep.bytes),document);
  });
  await assert.rejects(readMorphivArchive(noncanonical),/semantic document bytes are not canonical/i);
  const legacy = makeArchive('legacy-source-set',(_, __, master) => { delete master.evidence.archivedSourceIds; });
  const restored = await readMorphivArchive(legacy);
  assert.equal(restored.document.revision,edited.document.revision);
  assert.equal(restored.sources.size,2);
  assert.deepEqual(restored.preview.bytes,Buffer.from(edited.preview.bytes));
});

test('root translation batches accept distinct active roots and publish one atomic undo step', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'morphiv-translation-batch-'));
  t.after(() => fs.rm(directory,{recursive:true,force:true}));
  const workspace = new MorphivWorkspace(path.join(directory,'projects'));
  const source = await fixture();
  const sources = [];
  const sourceBytes = new Map();
  const id = 'root-translation-batch';
  for (let index = 0; index < 101; index++) {
    const sourceId = 'stone-' + index;
    sources.push(await inspectSource(source,{id:sourceId,name:'Stone '+index,provenance:{origin:'fixture'}}));
    sourceBytes.set(sourceId,source);
  }
  const initial = await workspace.initialize(semantic.createDocument({
    id,name:'Batch move',description:'101 source roots',kind:'scene',sources
  }),sourceBytes);
  const roots = initial.document.sources.map(item => `${item.id}:root`);
  const translations = roots.map((target,index) => ({kind:'set-transform',target,translation:[2+index*4,0,0]}));
  const failed = [
    [translations[0],translations[0]],
    [translations[0],{...translations[1],scale:[1,2,1]}],
    [translations[0],{...translations[1],translation:[0,Infinity,0]}],
    [translations[0],{...translations[1],target:`${initial.document.sources[1].id}:n0`}],
    Array(511).fill(translations[0])
  ];
  for (const operations of failed) await assert.rejects(workspace.applyRootTranslations(id,initial.document.revision,operations));
  assert.equal((await workspace.open(id)).document.revision,initial.document.revision);
  await assert.rejects(workspace.applyPlan(id,initial.document.revision,translations),/1–100/);
  const moved = await workspace.applyRootTranslations(id,initial.document.revision,translations);
  assert.deepEqual(moved.document.operations,translations);
  await assert.rejects(workspace.applyRootTranslations(id,initial.document.revision,translations),/changed/i);
  assert.equal(moved.preview.bounds.min[0],2);
  assert.equal(moved.preview.bounds.max[0],403);
  const undo = await workspace.moveHistory(id,moved.document.revision,-1);
  assert.equal(undo.document.revision,initial.document.revision);
  assert.equal(undo.canUndo,false);
  const redo = await workspace.moveHistory(id,undo.document.revision,1);
  assert.equal(redo.document.revision,moved.document.revision);
  const removed = await workspace.apply(id,redo.document.revision,{kind:'remove-source',target:roots[1]});
  await assert.rejects(workspace.applyRootTranslations(id,removed.document.revision,translations),/active source roots/);
  assert.equal((await workspace.open(id)).document.revision,removed.document.revision);
});
