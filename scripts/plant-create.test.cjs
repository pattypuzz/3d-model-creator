const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { crc32, deflateSync } = require('node:zlib');
const { prepareCreation, loadCreationReference, publishCreation } = require('../lib/plantCreate');
const { PlantWorkspace } = require('../lib/plantEnhancement');
const { exportAccepted } = require('../lib/plantExport');

function chunk(name, data) {
  const header = Buffer.alloc(8), checksum = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  header.write(name,4);
  checksum.writeUInt32BE(crc32(Buffer.concat([Buffer.from(name),data])));
  return Buffer.concat([header,data,checksum]);
}
function fixture(alpha) {
  const width=1024, height=1024, channels=alpha?4:3;
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=alpha?6:2;
  const stride=1+width*channels, raw=Buffer.alloc(stride*height);
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
    const inside=x>=256&&x<768&&y>=256&&y<768, offset=y*stride+1+x*channels;
    raw[offset]=inside?32:255;raw[offset+1]=inside?112:255;raw[offset+2]=inside?51:255;
    if(alpha)raw[offset+3]=inside?255:0;
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
const record = {slug:'test-plant',name:'Example plant',botanicalName:'Example species',cultivar:'Example',category:'shrub',catalogDescription:'A rounded shrub.',enabled:true,updateTime:'2030-01-01T00:00:00Z'};

test('exact catalog identity stays associated and invalid requests fail', async()=>{
  const prepared=await prepareCreation({catalogSlug:record.slug,size:1536},async slug=>{assert.equal(slug,record.slug);return record;});
  assert.equal(prepared.metadata.catalogRecordId,record.slug);
  assert.equal(prepared.metadata.botanicalName,record.botanicalName);
  assert.equal(prepared.catalogUpdateTime,record.updateTime);
  assert.match(prepared.prompt,/Example species/);
  assert.match(prepared.prompt,/No soil patch, soil disc or soil plate/);
  assert.match(prepared.prompt,/no underground roots, root mat/);
  const fern=await prepareCreation({catalogSlug:'test-fern'},async()=>({...record,slug:'test-fern',category:'fern',visualTraits:{form:'Rosette'}}));
  assert.match(fern.prompt,/stated Rosette form/);
  assert.doesNotMatch(fern.prompt,/full spreading mat/);
  const available={...record,assets:[{kind:'cutout',available:true,license:'owned',assetId:'ref-cutout',primary:true}]};
  const guided=await prepareCreation({catalogSlug:record.slug,size:1024},async()=>available);
  assert.equal(guided.referenceAssetId,'ref-cutout');
  assert.match(guided.prompt,/exact supplied plant image/);
  const tree = {...available,category:'tree',catalogDescription:null,visualTraits:{}};
  const guidedTree = await prepareCreation({catalogSlug:record.slug},async()=>tree);
  assert.equal(guidedTree.referenceAssetId,'ref-cutout');
  assert.match(guidedTree.prompt,/species-appropriate stems, trunk or crown/);
  assert.doesNotMatch(guidedTree.prompt,/closed leafy crown|lower leaves arch down/);
  await assert.rejects(prepareCreation({catalogSlug:record.slug,referenceMode:'description'},async()=>tree),/appearance notes/);
  const reference=await loadCreationReference(guided,async (slug,id)=>{
    assert.equal(slug,record.slug);assert.equal(id,'ref-cutout');
    return {bytes:fixture(true),ext:'.png',metadata:{catalogAssetId:id,catalogRecordId:slug,license:'owned',botanicalName:record.botanicalName,catalogUpdateTime:record.updateTime,sourceUri:'gs://authorized/reference.png'}};
  });
  assert.equal(reference.provenance.catalogRecordId,record.slug);
  assert.equal(reference.provenance.sourceSha256.length,64);
  await assert.rejects(loadCreationReference(guided,async()=>({bytes:fixture(true),ext:'.png',metadata:{catalogAssetId:'other',catalogRecordId:record.slug,license:'owned'}})),/could not be verified/);
  assert.equal((await prepareCreation({catalogSlug:record.slug,referenceMode:'description'},async()=>available)).referenceAssetId,null);
  await assert.rejects(prepareCreation({catalogSlug:record.slug,botanicalName:'Wrong species'},async()=>record),/differs/);
  await assert.rejects(prepareCreation({botanicalName:'Species',size:1024}),/visible plant form/);
  await assert.rejects(prepareCreation({catalogSlug:record.slug,size:2048},async()=>record),/1024 or 1536/);
  await assert.rejects(prepareCreation({catalogSlug:record.slug},async()=>({...record,enabled:false})),/enabled catalog/);
});

test('valid generated RGBA is pending review, rejected raw cannot export, accepted derivative is exact',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'plant-create-test-'));
  const destination=path.join(root,'exports');await fs.mkdir(destination);
  const workspace=new PlantWorkspace(path.join(root,'workspace'));
  try {
    const prepared=await prepareCreation({catalogSlug:record.slug,size:1024},async()=>record);
    const raw=fixture(false), rgba=fixture(true), evidence={alphaCoverage:.25,edgeCoverage:0,generation:{seed:12}};
    await assert.rejects(publishCreation(workspace,prepared,raw,rgba,{...evidence,edgeCoverage:5}),/clipped/);
    assert.equal((await workspace.list()).length,0);
    await assert.rejects(publishCreation(workspace,prepared,raw,raw,evidence),/RGBA dimensions/);
    const asset=await publishCreation(workspace,prepared,raw,rgba,evidence);
    const proposed=asset.versions.at(-1);
    assert.equal(asset.catalogRecordId,record.slug);
    assert.equal(asset.catalogAssetId,null);
    assert.equal(asset.generatedCutout,true);
    assert.equal(proposed.recipe,'create-cutout');
    assert.equal(proposed.evidence.identityStatus,'unverified');
    assert.equal(proposed.evidence.cutoutSha256,proposed.sha256);
    assert.equal(proposed.parentSha256,asset.versions[0].sha256);
    assert.equal(asset.acceptedVersionId,asset.originalVersionId);
    assert.equal(asset.decisions.length,0);
    await assert.rejects(exportAccepted(workspace,asset.assetId,destination),/accept the transparent cutout/);
    await assert.rejects(workspace.createImageCandidate(asset.assetId,asset.originalVersionId,'restore',raw,{}),/accept the generated transparent cutout/);
    await assert.rejects(workspace.createImageCandidate(asset.assetId,proposed.versionId,'restore',rgba,{}),/accept the generated transparent cutout/);
    await workspace.decide(asset.assetId,proposed.versionId,'reject');
    await assert.rejects(exportAccepted(workspace,asset.assetId,destination),/accept the transparent cutout/);
    await assert.rejects(workspace.decide(asset.assetId,proposed.versionId,'accept'),/Confirm the plant-only base/);
    await assert.rejects(workspace.decide(asset.assetId,proposed.versionId,'accept',true,['graphite']),/both graphite and light/);
    const reviewed=await workspace.decide(asset.assetId,proposed.versionId,'accept',true,['graphite','light']);
    assert.deepEqual(reviewed.decisions.at(-1).baseReview.reviewedBackgrounds,['graphite','light']);
    // Older decisions with matching pixels but no recorded background checks
    // must remain in history while requiring a fresh confirmation.
    const {dir,manifest:legacy}=await workspace.load(asset.assetId);
    delete legacy.decisions.at(-1).baseReview.reviewedBackgrounds;
    await workspace.saveManifest(dir,legacy);
    await assert.rejects(exportAccepted(workspace,asset.assetId,destination),/accept the transparent cutout/);
    await assert.rejects(workspace.createImageCandidate(asset.assetId,proposed.versionId,'restore',rgba,{}),/accept the generated transparent cutout/);
    await workspace.decide(asset.assetId,proposed.versionId,'accept',true,['graphite','light']);
    const result=await exportAccepted(workspace,asset.assetId,destination);
    assert.deepEqual(await fs.readFile(result.acceptedPath),rgba);
    assert.equal(result.receipt.files.accepted.hasAlpha,true);
    assert.equal(result.receipt.catalogRecordId,record.slug);
    assert.equal(result.receipt.acceptedVersion.evidence.identityStatus,'unverified');
    await assert.rejects(workspace.createImageCandidate(asset.assetId,asset.originalVersionId,'restore',raw,{}),/accept the generated transparent cutout/);
    const improved=await workspace.createImageCandidate(asset.assetId,proposed.versionId,'restore',rgba,{});
    await workspace.decide(asset.assetId,improved.versions.at(-1).versionId,'accept',true,['light','graphite']);
    const descendant=await exportAccepted(workspace,asset.assetId,destination);
    assert.deepEqual(await fs.readFile(descendant.acceptedPath),rgba);
    await workspace.decide(asset.assetId,asset.originalVersionId,'rollback');
    await assert.rejects(exportAccepted(workspace,asset.assetId,destination),/accept the transparent cutout/);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});
