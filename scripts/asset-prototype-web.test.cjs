const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createPrototype} = require('../lib/assetPrototype');

test('portable web reader restores exact compressed and shared representations and rejects corruption', async () => {
  const {openAssetPrototype} = await import('../renderer/asset-prototype.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-prototype-web-'));
  const pack = path.join(root, 'fixture.morphiv');
  const bytes = Buffer.from('opaque-source-preserved '.repeat(1000));
  createPrototype(pack, {assetId:'example', name:'Example', representations:[
    {id:'first', state:'summer', format:'dae', bytes, hold:'Unverified appearance'},
    {id:'second', state:'winter', format:'dae', bytes, hold:'Unverified appearance'}
  ],assemblies:[{id:'demo',units:'m',instances:[{id:'one',representationId:'first',translationM:[0,0,0]},
    {id:'two',representationId:'first',translationM:[1,0,0]}],constraints:[{status:'unverified',evidence:'Illustrative spacing'}]}]},{chunking:'hybrid-v1'});
  const manifestBytes = await fs.readFile(path.join(pack, 'manifest.json'));
  const readBlob = hash => fs.readFile(path.join(pack, 'blobs', hash));
  const opened = await openAssetPrototype(manifestBytes, readBlob);
  const {selectRepresentation}=require('../lib/assetPrototype');
  assert.equal(selectRepresentation(pack,{state:'summer',format:'dae'}).id,'first');
  assert.equal(opened.select({state:'summer',format:'dae'}).hold,'Unverified appearance');
  assert.throws(()=>opened.select({state:'summer',target:'ios-ar'}),/unavailable/);
  assert.equal(opened.manifest.representations.length, 2);
  const group=opened.selectAssembly('demo');
  assert.equal(group.instances.length,2);
  assert.equal(group.instances[1].representation.hold,'Unverified appearance');
  assert.deepEqual(group.instances[1].translationM,[1,0,0]);
  assert.equal(group.constraints[0].status,'unverified');
  group.instances[1].translationM[0]=99;
  assert.equal(opened.selectAssembly('demo').instances[1].translationM[0],1);
  assert.deepEqual(Buffer.from(await opened.restore('first')), bytes);
  assert.deepEqual(Buffer.from(await opened.restore('second')), bytes);
  assert.equal(opened.stats().resourceRequests,1);
  assert.equal(opened.stats().reusedResources,1);
  await assert.rejects(opened.restore('unavailable'), /unavailable/);
  const damaged = await openAssetPrototype(manifestBytes, async hash => {
    const blob = await readBlob(hash); blob[0] ^= 1; return blob;
  });
  await assert.rejects(damaged.restore('first'), /integrity/);
  const altered = JSON.parse(manifestBytes);
  altered.name = 'modified';
  await assert.rejects(openAssetPrototype(Buffer.from(JSON.stringify(altered)),readBlob), /revision integrity/);
});
