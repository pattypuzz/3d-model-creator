const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PhotoCapture} = require('../lib/photoCapture');

const provenance = {rights:'owned',sameSpecimen:true,ageConvention:'appearance-only',ageYears:null,notes:'Synthetic fixture'};

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'capture-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const input = path.join(root,'input');
  await fs.mkdir(input);
  for(let i=0;i<12;i++)await fs.writeFile(path.join(input,i+'.jpg'),Buffer.from('synthetic image '+i));
  return {input,capture:new PhotoCapture(path.join(root,'output'))};
}

test('reserved queued reconstruction rejects a replaced image before native work',async t=>{
  const {capture,input}=await fixture(t);
  const selected=await capture.select(input);
  let proceed;
  const operation=capture.run(selected.path,provenance,callback=>new Promise((resolve,reject)=>{
    proceed=()=>callback().then(resolve,reject);
  }));
  assert.equal(capture.status().active,true);
  await fs.writeFile(path.join(input,'3.jpg'),Buffer.from('synthetic altered file'));
  await proceed();
  await assert.rejects(operation,/photographs changed/);
  assert.equal(capture.status().active,false);
});

test('reserved queued reconstruction cancels without launching native work',async t=>{
  const {capture,input}=await fixture(t);
  const selected=await capture.select(input);
  let proceed;
  const operation=capture.run(selected.path,provenance,callback=>new Promise((resolve,reject)=>{
    proceed=()=>callback().then(resolve,reject);
  }));
  capture.cancel();
  await proceed();
  await assert.rejects(operation,/abort/i);
  assert.equal(capture.status().message,'Object Capture canceled.');
});

test('symlink masquerading as a photo is rejected',async t=>{
  const {capture,input}=await fixture(t);
  await fs.symlink(path.join(input,'1.jpg'),path.join(input,'alias.jpg'));
  await assert.rejects(capture.select(input),/regular local files/);
});
