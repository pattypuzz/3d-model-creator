import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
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
import { currentMaterializerIdentity, inspectSource } from '../lib/morphivModel.mjs';
import dimensions from '../lib/generationDimensions.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);
const cli = fileURLToPath(new URL('./morphiv-agent.mjs',import.meta.url));

test('frozen signed Electron archive replays bend and sculpt under system Node byte-exactly', async () => {
  const archive = fileURLToPath(new URL('./fixtures/morphiv-replay/legacy-electron-limestone.morphiv',import.meta.url));
  const manifest = prototype.loadPrototype(archive);
  assert.equal(manifest.revision,'482abc2e635f3e6b6a0f64329e5f5c45e76b5521ce71a3804711b016ffded0b8');
  assert.equal(manifest.representations.find(rep => rep.id === 'master').evidence.materializer, undefined);
  const { document, preview, compatibility } = await readMorphivArchive(archive);
  assert.equal(document.revision,'6619af13c1c17914a6363cda244a1c27f86b2d4f9c899b162ef6b15ae2eee31f');
  assert.ok(document.operations.some(op => op.kind === 'bend'));
  assert.ok(document.operations.some(op => op.kind === 'sculpt'));
  assert.equal(sha(preview.bytes),'979548f5c60fe5dc3a31a4962d1ae551763f992693a14731bd16ad86de93d7a9');
  assert.equal(compatibility.status,'verified-replay');
  assert.equal(compatibility.declaredMaterializer,null);
  assert.equal(compatibility.archivedMaster.generator,'glTF-Transform v4.4.0');
  const inspected = JSON.parse((await run(process.execPath,[cli,'inspect',archive])).stdout);
  assert.deepEqual(inspected.document,document);
  assert.deepEqual(inspected.compatibility,compatibility);
});

test('semantic archive open pins the manifest throughout asynchronous source inspection', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'morphiv-archive-snapshot-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const fixture = fileURLToPath(new URL('./fixtures/morphiv-replay/legacy-electron-limestone.morphiv',import.meta.url));
  const archive = path.join(directory,'frozen-copy.morphiv');
  await fs.cp(fixture,archive,{recursive:true,errorOnExist:true,force:false});
  const manifestFile = path.join(archive,'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile,'utf8'));
  const opening = readMorphivArchive(archive);
  // The synchronous snapshot, semantic and first source restores have run.
  // Source inventory verification now yields before the master is restored.
  // Replacing this temporary manifest cannot change the already pinned open.
  manifest.name = 'Conflicting on-disk manifest';
  writeFileSync(manifestFile,JSON.stringify(manifest)+'\n');
  const opened = await opening;
  assert.equal(opened.compatibility.replayVerified,true);
  assert.equal(opened.document.revision,'6619af13c1c17914a6363cda244a1c27f86b2d4f9c899b162ef6b15ae2eee31f');
  assert.equal(sha(opened.preview.bytes),'979548f5c60fe5dc3a31a4962d1ae551763f992693a14731bd16ad86de93d7a9');
  await assert.rejects(readMorphivArchive(archive),/Prototype revision mismatch/);
});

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
  assert.deepEqual(changed.preview.components.find(item=>item.id===`${sourceId}:n0`).worldAxisScale,[2,2,2]);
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
  const materializer = currentMaterializerIdentity();
  assert.deepEqual(prototype.loadPrototype(destination).representations.find(rep => rep.id === 'master').evidence.materializer,materializer);
  assert.deepEqual(imported.compatibility.declaredMaterializer,materializer);
  assert.equal(imported.compatibility.replayVerified,true);
  assert.equal(imported.compatibility.archivedMaster.generator,'glTF-Transform v4.4.0');
  assert.deepEqual(materializer.libraries,{'@gltf-transform/core':'4.4.0','@gltf-transform/extensions':'4.4.0','@gltf-transform/functions':'4.4.0',meshoptimizer:'1.2.0',three:'0.160.0'});
  await assert.rejects(workspace.save(id,edited.document.revision,destination),/exist/i);
  const other = new MorphivWorkspace(path.join(directory,'new-projects'));
  const adopted = await other.importArchive(destination);
  assert.equal(adopted.document.revision,edited.document.revision);
  const reopened = await other.open(id);
  assert.deepEqual(reopened.preview.bytes,edited.preview.bytes);
  const newer = await workspace.apply(id,edited.document.revision,{kind:'set-transform',target:`${sourceId}:root`,translation:[3,0,0]});
  const nextArchive = path.join(directory,'agent-edited.morphiv');
  await workspace.save(id,newer.document.revision,nextArchive);
  await assert.rejects(writeMorphivArchive(path.join(directory,'stale-preview.morphiv'),newer.document,() => source,edited.preview),/Materialize the current semantic revision/);
  const fork = await other.importArchive(nextArchive);
  assert.notEqual(fork.document.id,id);
  assert.equal(fork.document.sources[0].id,sourceId);
  assert.deepEqual(fork.preview.bytes,newer.preview.bytes);
  assert.equal(fork.preview.semanticRevision,fork.document.revision);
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

  const invalidIdentity = makeArchive('malformed-materializer',(_, __, master) => { master.evidence.materializer = {}; });
  await assert.rejects(readMorphivArchive(invalidIdentity,{allowReadOnly:true}),/Invalid archive materializer identity/);
  const foreignGenerator = makeArchive('wrong-generator',(_, __, master) => { master.evidence.materializer.generator = 'Different generator'; });
  await assert.rejects(readMorphivArchive(foreignGenerator,{allowReadOnly:true}),/generator binding mismatch/);

  const otherRuntime = makeArchive('foreign-runtime-exact',(_, __, master) => { master.evidence.materializer.runtime.node = '99.0.0'; });
  const compatible = await readMorphivArchive(otherRuntime);
  assert.equal(compatible.compatibility.replayVerified,true);
  assert.notDeepEqual(compatible.compatibility.declaredMaterializer,compatible.compatibility.currentMaterializer);
  assert.deepEqual(compatible.preview.bytes,Buffer.from(edited.preview.bytes));

  const unknownEngine = makeArchive('unknown-engine',(_, __, master) => { master.evidence.materializer.engine = 'morphiv-materializer-v99'; });
  const readOnly = await readMorphivArchive(unknownEngine,{allowReadOnly:true});
  assert.equal(readOnly.compatibility.status,'read-only');
  assert.equal(readOnly.compatibility.reason,'unsupported-materializer');
  assert.equal(readOnly.compatibility.replayVerified,false);
  assert.equal(readOnly.preview,null);
  assert.deepEqual(readOnly.archivedMaster,Buffer.from(edited.preview.bytes));
  assert.equal(readOnly.sources.size,2);
  await assert.rejects(readMorphivArchive(unknownEngine),/replay could not be verified/);
  await assert.rejects(workspace.importArchive(unknownEngine),/replay could not be verified/);
  const readOnlyInspection = JSON.parse((await run(process.execPath,[cli,'inspect',unknownEngine])).stdout);
  assert.equal(readOnlyInspection.compatibility.status,'read-only');
  assert.equal(Object.hasOwn(readOnlyInspection,'bounds'),false);
  const rejectedPlan = path.join(directory,'read-only-plan.json');
  const rejectedOutput = path.join(directory,'read-only-edit.morphiv');
  await fs.writeFile(rejectedPlan,JSON.stringify({expectedRevision:edited.document.revision,operations:[]}));
  await assert.rejects(run(process.execPath,[cli,'apply',unknownEngine,rejectedPlan,rejectedOutput]),/replay could not be verified/);
  await assert.rejects(fs.lstat(rejectedOutput),{code:'ENOENT'});

  // Valid GLB bytes and canonical manifest hashes cannot substitute for replay.
  const fraudulentMaster = makeArchive('same-engine-master-mismatch',(_, __, master) => { master.bytes = source; });
  await assert.rejects(readMorphivArchive(fraudulentMaster,{allowReadOnly:true}),/replay does not match its declared/);
  const foreignMismatch = makeArchive('foreign-runtime-master-mismatch',(_, __, master) => {
    master.evidence.materializer.runtime.node = '99.0.0';
    master.bytes = source;
  });
  const mismatch = await readMorphivArchive(foreignMismatch,{allowReadOnly:true});
  assert.equal(mismatch.compatibility.reason,'replay-mismatch');
  assert.equal(mismatch.preview,null);
  assert.deepEqual(mismatch.archivedMaster,source);
  await assert.rejects(readMorphivArchive(foreignMismatch),/replay could not be verified/);
  const invalidSourceForForeignEngine = makeArchive('foreign-engine-source-binding',(_, __, master, archivedSource) => {
    master.evidence.materializer.engine = 'morphiv-materializer-v99';
    archivedSource.evidence.sourceId = 'conflicting-id';
  });
  await assert.rejects(readMorphivArchive(invalidSourceForForeignEngine,{allowReadOnly:true}),/source binding mismatch/);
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
