const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { DefinitiveProviderError, createRodinProvider, recoverableGeneration, approvedModelUrl, readBounded, verifyEmbeddedGlb } = require('../lib/morphivGeneration.js');

function fixture() {
  const doc={asset:{version:'2.0'},buffers:[{byteLength:36}],bufferViews:[{buffer:0,byteLength:36}],
    accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3',min:[0,0,0],max:[1,1,0]}],
    meshes:[{primitives:[{attributes:{POSITION:0}}]}],nodes:[{mesh:0}],scenes:[{nodes:[0]}],scene:0};
  const raw=Buffer.from(JSON.stringify(doc));
  const json=Buffer.alloc(Math.ceil(raw.length/4)*4,0x20); raw.copy(json);
  const bytes = Buffer.alloc(20 + json.length + 8 + 36);
  bytes.write('glTF'); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(json.length, 12); bytes.writeUInt32LE(0x4e4f534a, 16); json.copy(bytes, 20);
  const end=20+json.length;
  bytes.writeUInt32LE(36,end);bytes.writeUInt32LE(0x004e4942,end+4);
  [0,0,0,1,0,0,0,1,0].forEach((v,i)=>bytes.writeFloatLE(v,end+8+i*4));
  return bytes;
}

async function environment(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'morphiv-generation-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, projectId: 'test-project', revision: 'a'.repeat(64), prompt: 'A natural limestone planter' };
}

test('interrupting polling resumes the exact paid request without replacement submission', async t => {
  const args = await environment(t), bytes = fixture();
  let submissions = 0, retrievals = 0;
  const provider = {
    submit: async () => { submissions++; return 'test-request-1'; },
    retrieve: async requestId => {
      assert.equal(requestId, 'test-request-1');
      if (++retrievals === 1) throw new Error('Connection lost');
      return bytes;
    },
  };
  const add = async (model, job) => { assert.deepEqual(model, bytes); return job; };
  await assert.rejects(recoverableGeneration({ ...args, provider, add }), /Connection lost/);
  const job = await recoverableGeneration({ ...args, revision: 'b'.repeat(64), provider, add });
  assert.equal(job.requestId, 'test-request-1');
  assert.equal(submissions, 1); assert.equal(retrievals, 2);
  const receipt = JSON.parse(await fs.readFile(path.join(args.root, job.jobId, 'receipt.json'), 'utf8'));
  assert.equal(receipt.phase, 'committed'); assert.equal(receipt.modelSHA256, job.modelSHA256);
  assert.equal(receipt.committedAgainstRevision, 'b'.repeat(64));
  await assert.rejects(recoverableGeneration({ ...args, provider, add }), /already added/);
  assert.equal(submissions, 1);
});

test('unconfirmed submission remains held and cannot silently charge again', async t => {
  const args = await environment(t);
  let submissions = 0;
  const provider = { submit: async () => { submissions++; throw new Error('Lost POST response'); } };
  const add = async () => assert.fail('Model must not be added');
  await assert.rejects(recoverableGeneration({ ...args, provider, add }), /Submission is unconfirmed/);
  await assert.rejects(recoverableGeneration({ ...args, provider, add }), /no second request was sent/);
  assert.equal(submissions, 1);
});

test('confirmed rejection permits explicit retry of same input while retaining failed attempt', async t => {
  const args = await environment(t), bytes = fixture();
  let submissions = 0;
  const provider = { submit:async()=>{if (++submissions===1) throw new DefinitiveProviderError('HTTP 401');return 'request-retry';}, retrieve:async()=>bytes };
  const add=async(_bytes,job)=>job;
  await assert.rejects(recoverableGeneration({...args,provider,add}),/HTTP 401/);
  const job=await recoverableGeneration({...args,provider,add});
  const receipt=JSON.parse(await fs.readFile(path.join(args.root,job.jobId,'receipt.json'),'utf8'));
  assert.equal(receipt.attempt,2);
  assert.equal(receipt.attemptHistory[0].failure,'HTTP 401');
  assert.equal(submissions,2);
});

test('completed paid malformed response is retained and the same request is retrieved again',async t=>{
  const args=await environment(t), bytes=fixture();
  let submits=0,downloads=0;
  const provider={submit:async()=>{submits++;return 'test-malformed';},retrieve:async()=>++downloads===1?Buffer.from('invalid model bytes'):bytes};
  const add=async(_bytes,job)=>job;
  await assert.rejects(recoverableGeneration({...args,provider,add}),/Original provider response retained/);
  const job=await recoverableGeneration({...args,provider,add});
  assert.equal(submits,1);
  assert.equal(downloads,2);
  const retained=(await fs.readdir(path.join(args.root,job.jobId))).find(name=>name.startsWith('failed-model-'));
  assert.ok(retained);
  assert.equal((await fs.readFile(path.join(args.root,job.jobId,retained))).toString(),'invalid model bytes');
});

test('failed publication retains exact downloaded source and retries without network', async t => {
  const args = await environment(t), bytes = fixture();
  let submits = 0, downloads = 0;
  const provider = { submit: async () => { submits++; return 'test-request-2'; }, retrieve: async () => { downloads++; return bytes; } };
  await assert.rejects(recoverableGeneration({ ...args, provider, add: async () => { throw new Error('Project changed'); } }), /Original generated model retained at/);
  const job = await recoverableGeneration({ ...args, provider, add: async (model, metadata) => { assert.deepEqual(model, bytes); return metadata; } });
  assert.equal(submits, 1); assert.equal(downloads, 1);
  assert.deepEqual(await fs.readFile(path.join(args.root, job.jobId, 'model.glb')), bytes);
});

test('Rodin REST contract uses fixed queue, one POST and bounded unauthenticated media request', async () => {
  const calls = [], bytes = fixture(), media = 'https://v3.fal.media/files/model.glb';
  const provider = createRodinProvider('test-key', async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/rodin')) return Response.json({ request_id: 'request-3' });
    if (url.endsWith('/status')) return Response.json({ status: 'COMPLETED' });
    if (url.endsWith('/request-3')) return Response.json({ model_mesh: { url: media } });
    if (url === media) return new Response(bytes);
    assert.fail('Unexpected destination');
  });
  const requestId = await provider.submit('A limestone planter');
  assert.deepEqual(await provider.retrieve(requestId, () => {}), bytes);
  assert.equal(calls[0].url, 'https://queue.fal.run/fal-ai/hyper3d/rodin');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(JSON.parse(calls[0].options.body).material, 'PBR');
  assert.equal(calls[1].url, 'https://queue.fal.run/fal-ai/hyper3d/requests/request-3/status');
  assert.equal(calls[2].url, 'https://queue.fal.run/fal-ai/hyper3d/requests/request-3');
  assert.equal(calls[3].url, media); assert.equal(calls[3].options.headers, undefined);
  assert.ok(calls.every(call => call.options.redirect === 'error'));
  assert.equal(calls.filter(call => call.options.method === 'POST').length, 1);
});

test('media rejects untrusted URLs, truncated GLBs and oversized streamed responses', async () => {
  for (const bad of ['http://v3.fal.media/model.glb', 'https://fal.media.example.net/model.glb', 'https://127.0.0.1/model.glb', 'https://user@fal.media/model.glb', 'https://fal.media:8080/model.glb']) {
    assert.throws(() => approvedModelUrl(bad), /supported HTTPS storage/);
  }
  const bad = fixture(); bad.writeUInt32LE(bad.length + 1, 8);
  assert.throws(() => verifyEmbeddedGlb(bad), /complete GLB/);
  const streamed = new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(8)); controller.close(); } }));
  await assert.rejects(readBounded(streamed, 4), /supported size/);
});
