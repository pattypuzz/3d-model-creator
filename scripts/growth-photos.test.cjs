const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash,randomUUID} = require('node:crypto');
const {GrowthWorkspace} = require('../lib/growthWorkspace');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const url = 'https://example.org/reference';
const image = Buffer.from([255,216,255,217]);
const source = Buffer.from('synthetic mesh');
const candidate = Buffer.from('synthetic candidate');
const stagePreview = Buffer.from([137,80,78,71,13,10,26,10,1]);
const keys = ['atPlanting','year1','year3','year5','year10','year20','mature'];

test('copied age references retain conventions, bind stage approvals and block altered evidence', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'growth-photos-test-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  // All paths, including mutated files and cleanup, are synthetic fixture paths.
  const input = path.join(root,'input');
  const dest = path.join(root,'export');
  await fs.mkdir(input);
  await fs.mkdir(dest);
  const manifest = {kind:'model3d',catalogRecordId:'pine',catalogAssetId:'pine:model:0',
    assetId:'asset',acceptedVersionId:'v1',botanicalName:'Pinus strobus',provenance:{license:'owned'},
    growth:Object.fromEntries(keys.map(key => [key,{heightFt:1,spreadFt:1,form:'pyramidal',canopyDensity:'sparse'}]))};
  const bytes = source;
  const version = {fileName:'source.glb',versionId:'v1',sha256:hash(bytes)};
  const workspace = {load:async()=>({manifest}),readVersion:async()=>({bytes,version})};
  const fakeWorker = async (_bytes,dir) => {
    const directory = path.join(dir,'growth-'+randomUUID());
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory,'year1.glb'),candidate);
    await fs.writeFile(path.join(directory,'year1.png'),stagePreview);
    return {directory,evidence:{},stages:[{key:'year1',evidence:{candidateSha256:hash(candidate),sourceSha256:hash(source),previewSha256:hash(stagePreview)}}]};
  };
  const growth = new GrowthWorkspace(path.join(root,'growth'),fakeWorker);
  const observations = [
    {convention:'years-after-landscape-planting',ageYears:1,label:'1',appearance:'juvenile',ageSourceUrl:url,context:'Synthetic exact elapsed age.'},
    {convention:'nursery-stock-years',ageYears:2,label:'2-0',appearance:'juvenile',ageSourceUrl:url,context:'Synthetic nursery age.'}
  ];
  const reference = {file:'pine.jpg',taxon:{grain:'species',scientificName:'Pinus strobus'},sourceUrl:url,
    attribution:'Fixture author',license:'held-private-review',licenseEvidenceUrl:url,sha256:hash(image),observations};
  const manifestFile = path.join(input,'references.json');
  await fs.writeFile(manifestFile,JSON.stringify({schema:1,references:[reference]}));
  await fs.writeFile(path.join(input,'pine.jpg'),image);
  const imported = await growth.importPhotos(workspace,'asset',manifestFile);
  assert.equal(imported.assignments.year1[0].match,'exact-landscape-age');
  assert.equal(imported.assignments.year1[1].match,'appearance-context-only');
  assert.equal(imported.assignments.year1[0].usage,'private-visual-review-only');
  await fs.writeFile(path.join(input,'pine.jpg'),Buffer.from('changed original'));
  const photoManifest = {id:imported.id,manifestSha256:imported.manifestSha256};
  const pending = await growth.readPendingPhoto(workspace,'asset',photoManifest,reference.sha256);
  assert.deepEqual(pending.bytes,image);
  assert.equal(pending.mimeType,'image/jpeg');
  await assert.rejects(growth.readPendingPhoto(workspace,'asset',{...photoManifest,manifestSha256:'0'.repeat(64)},reference.sha256),/integrity/);
  await assert.rejects(growth.readPendingPhoto(workspace,'asset',photoManifest,'0'.repeat(64)),/unavailable/);
  const unrelated = {load:async()=>({manifest:{...manifest,catalogRecordId:'other'}})};
  await assert.rejects(growth.readPendingPhoto(unrelated,'other',photoManifest,reference.sha256),/another exact catalog taxon/);

  const job = await growth.generate(workspace,'asset',{photoManifest:{id:imported.id,manifestSha256:imported.manifestSha256}});
  await assert.rejects(growth.generate(workspace,'asset',{photoManifest:{id:imported.id,manifestSha256:'0'.repeat(64)}}),/integrity/);
  const loaded = await growth.load(job.jobId);
  loaded.job.stages[0].evidence.sourceSha256 = '0'.repeat(64);
  await growth.save(loaded.dir,loaded.job);
  await assert.rejects(growth.review(job.jobId,'year1','approve',workspace),/source binding/);
  loaded.job.stages[0].evidence.sourceSha256 = hash(source);
  await growth.save(loaded.dir,loaded.job);
  const preview = await growth.readPhoto(job.jobId,reference.sha256);
  assert.deepEqual(preview.bytes,image);
  await growth.reviewAppearance(job.jobId,'year1',reference.sha256,'pass','Verified reference appearance.',workspace);
  const approved = await growth.review(job.jobId,'year1','approve',workspace);
  assert.equal(approved.stages[0].decisionBinding.photoManifestSha256,imported.manifestSha256);
  const exported = await growth.export(job.jobId,'year1',dest,workspace);
  assert.deepEqual(exported.files,['year1.glb','year1.png','receipt.json']);
  const exportedReceipt = JSON.parse(await fs.readFile(path.join(exported.directory,'receipt.json'),'utf8'));
  assert.equal(exportedReceipt.photoReferences.manifestSha256,imported.manifestSha256);
  const storedPhoto = path.join(growth.photoRoot,imported.id,'pine.jpg');
  await fs.chmod(storedPhoto,0o600);
  await fs.writeFile(storedPhoto,Buffer.from('synthetic altered file'));
  await assert.rejects(growth.export(job.jobId,'year1',dest,workspace),/integrity/);
});

test('cultivar context cannot claim exact age and unrelated taxa fail closed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'growth-photo-taxa-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  await fs.writeFile(path.join(root,'pine.jpg'),image);
  const manifest = {kind:'model3d',catalogRecordId:'pine',botanicalName:'Pinus strobus',
    cultivar:'Fixture Cultivar',provenance:{license:'owned'}};
  const workspace = {load:async()=>({manifest})};
  const growth = new GrowthWorkspace(path.join(root,'growth'));
  const record = {file:'pine.jpg',taxon:{grain:'species',scientificName:'Pinus strobus'},
    sourceUrl:url,attribution:'Fixture author',license:'public-domain',licenseEvidenceUrl:url,sha256:hash(image),
    observations:[{convention:'years-after-landscape-planting',ageYears:1,label:'1',appearance:'juvenile',ageSourceUrl:url,context:'Synthetic.'}]};
  const file = path.join(root,'refs.json');
  const put = async () => fs.writeFile(file,JSON.stringify({schema:1,references:[record]}));
  await put();
  const imported = await growth.importPhotos(workspace,'asset',file);
  assert.equal(imported.references[0].taxonScope,'species-context-only');
  assert.equal(imported.assignments.year1[0].match,'species-context-only');
  record.taxon = {grain:'cultivar',scientificName:'Pinus strobus',cultivar:'Different Cultivar'};
  await put();
  await assert.rejects(growth.importPhotos(workspace,'asset',file),/exact catalog taxon/);
  record.taxon = {grain:'species',scientificName:'Pinus ponderosa'};
  await put();
  await assert.rejects(growth.importPhotos(workspace,'asset',file),/exact catalog taxon/);
});

test('conflicting landscape ages cannot be assigned as exact stage evidence', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'growth-photo-conflict-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  await fs.writeFile(path.join(root,'pine.jpg'),image);
  const manifest = {kind:'model3d',catalogRecordId:'pine',botanicalName:'Pinus strobus',provenance:{license:'owned'}};
  const workspace = {load:async()=>({manifest})};
  const growth = new GrowthWorkspace(path.join(root,'growth'));
  const record = {file:'pine.jpg',taxon:{grain:'species',scientificName:'Pinus strobus'},
    sourceUrl:url,attribution:'Fixture author',license:'public-domain',licenseEvidenceUrl:url,sha256:hash(image),
    observations:[1,3].map(ageYears=>({convention:'years-after-landscape-planting',ageYears,label:String(ageYears),
      appearance:'juvenile',ageSourceUrl:url,context:'Conflicting synthetic date.'}))};
  const file = path.join(root,'refs.json');
  await fs.writeFile(file,JSON.stringify({schema:1,references:[record]}));
  const imported = await growth.importPhotos(workspace,'asset',file);
  assert.equal(Object.values(imported.assignments).flat().some(item=>item.match==='exact-landscape-age'),false);
});
