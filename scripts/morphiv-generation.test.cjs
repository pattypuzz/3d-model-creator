const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { DefinitiveProviderError, InvalidCompletedResultError, createRodinProvider, recoverableGeneration, approvedModelUrl, readBounded, verifyEmbeddedGlb } = require('../lib/morphivGeneration.js');

function fixture(change=()=>{}) {
  const doc={asset:{version:'2.0'},buffers:[{byteLength:36}],bufferViews:[{buffer:0,byteLength:36}],
    accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3',min:[0,0,0],max:[1,1,0]}],
    meshes:[{primitives:[{attributes:{POSITION:0}}]}],nodes:[{mesh:0}],scenes:[{nodes:[0]}],scene:0};
  change(doc);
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

const hash = value => createHash('sha256').update(value).digest('hex');
const promptHash = args => hash(args.prompt.trim());
const jobId = args => hash(JSON.stringify([args.projectId,args.revision,args.prompt.trim(),'fal-ai/hyper3d/rodin']));
const scopeDirectory = args => path.join(args.root, `scope-${hash(JSON.stringify([args.projectId,promptHash(args)]))}`);
const jobDirectory = (args, id = jobId(args)) => path.join(scopeDirectory(args),id);
const readReceipt = async (args, id = jobId(args)) => JSON.parse(await fs.readFile(path.join(jobDirectory(args,id),'receipt.json'),'utf8'));
const successfulAdd = async (_bytes, job) => job;

async function legacyReceipt(args, fields) {
  const directory = path.join(args.root, jobId(args));
  await fs.mkdir(directory);
  const bytes = Buffer.from(JSON.stringify({schema:1,jobId:jobId(args),projectId:args.projectId,revision:args.revision,
    promptSHA256:promptHash(args),attempt:1,...fields})+'\n');
  await fs.writeFile(path.join(directory,'receipt.json'),bytes);
  return { directory, bytes };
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
  const receipt = await readReceipt(args,job.jobId);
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
  const receipt=await readReceipt(args,job.jobId);
  assert.equal(receipt.attempt,2);
  assert.equal(receipt.attemptHistory[0].failure,'HTTP 401');
  assert.equal(submissions,2);
});

test('completed invalid model is held until the same saved request is explicitly retried',async t=>{
  const args=await environment(t), bytes=fixture();
  let submits=0,downloads=0,confirmed=0;
  const provider={submit:async()=>{submits++;return 'test-malformed';},retrieve:async id=>{
    assert.equal(id,'test-malformed');
    return ++downloads===1?Buffer.from('invalid model bytes'):bytes;
  }};
  const add=successfulAdd;
  await assert.rejects(recoverableGeneration({...args,provider,add}),/Original provider response retained/);
  const held=await readReceipt(args);
  assert.equal(held.phase,'invalid-result');
  assert.equal(held.requestId,'test-malformed');
  await assert.rejects(recoverableGeneration({...args,provider,add}),/Confirm retrying the same request/);
  await assert.rejects(recoverableGeneration({...args,provider,add,confirmRecovery:async()=>false}),/no new request was sent/);
  assert.equal(downloads,1);
  const job=await recoverableGeneration({...args,revision:'b'.repeat(64),provider,add,confirmRecovery:async receipt=>{
    confirmed++;
    assert.equal(receipt.requestId,'test-malformed');
    assert.equal(receipt.jobId,held.jobId);
    return true;
  }});
  assert.equal(confirmed,1);
  assert.equal(submits,1);
  assert.equal(downloads,2);
  const retained=(await fs.readdir(jobDirectory(args,job.jobId))).find(name=>name.startsWith('failed-model-'));
  assert.ok(retained);
  assert.equal((await fs.readFile(path.join(jobDirectory(args,job.jobId),retained))).toString(),'invalid model bytes');
});

test('failed publication retains exact downloaded source and retries without network', async t => {
  const args = await environment(t), bytes = fixture();
  let submits = 0, downloads = 0;
  const provider = { submit: async () => { submits++; return 'test-request-2'; }, retrieve: async () => { downloads++; return bytes; } };
  await assert.rejects(recoverableGeneration({ ...args, provider, add: async () => { throw new Error('Project changed'); } }), /Original generated model retained at/);
  const job = await recoverableGeneration({ ...args, provider, add: async (model, metadata) => { assert.deepEqual(model, bytes); return metadata; } });
  assert.equal(submits, 1); assert.equal(downloads, 1);
  assert.deepEqual(await fs.readFile(path.join(jobDirectory(args,job.jobId),'model.glb')), bytes);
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


test('scoped corrupt, missing and oversized receipts hold only the matching input across revisions', async t => {
  const args=await environment(t), bytes=fixture();
  let submits=0;
  const provider={submit:async()=>`scoped-request-${++submits}`,retrieve:async()=>bytes};
  for (const [index,receipt] of [Buffer.from('{ broken'),null,Buffer.alloc(4*1024*1024+1,0x20)].entries()) {
    const bad={...args,prompt:`corrupt input ${index}`};
    const directory=jobDirectory(bad);
    await fs.mkdir(directory,{recursive:true});
    if (receipt) await fs.writeFile(path.join(directory,'receipt.json'),receipt);
    await assert.rejects(recoverableGeneration({...bad,revision:'b'.repeat(64),provider,add:successfulAdd}),/needs repair/);
    assert.equal(submits,0);
  }
  const job=await recoverableGeneration({...args,provider,add:successfulAdd});
  assert.equal(job.requestId,'scoped-request-1');
  const independentProject={...args,projectId:'another-project',prompt:'corrupt input 0'};
  assert.equal((await recoverableGeneration({...independentProject,provider,add:successfulAdd})).requestId,'scoped-request-2');
});

test('unreadable unscoped legacy receipts are held, including prior revisions', async t => {
  const args=await environment(t);
  let submits=0;
  const provider={submit:async()=>{submits++;return 'should-not-submit';},retrieve:async()=>fixture()};
  for (const [index,receipt] of [Buffer.from('{ broken'),null,Buffer.alloc(4*1024*1024+1,0x20)].entries()) {
    const root=await fs.mkdtemp(path.join(args.root,'legacy-root-'));
    const old={...args,root,revision:`old-revision-${index}`};
    const directory=path.join(root,jobId(old));
    await fs.mkdir(directory);
    if (receipt) await fs.writeFile(path.join(directory,'receipt.json'),receipt);
    await assert.rejects(recoverableGeneration({...args,root,provider,add:successfulAdd}),error=>{
      assert.match(error.message,/needs repair/);
      assert.ok(error.message.includes(jobId(old)));
      return true;
    });
  }
  assert.equal(submits,0);
});

test('oversized but readable legacy retry history migrates and retains original receipt and request ID',async t=>{
  const args=await environment(t), bytes=fixture();
  const attemptHistory=Array.from({length:40},(_,index)=>({attempt:index+1,requestId:`failed-${index}`,failure:'rejected '.repeat(150),retainedResponse:null}));
  const old=await legacyReceipt(args,{phase:'queued',requestId:'legacy-request-41',attempt:41,attemptHistory});
  assert.ok(old.bytes.length>16*1024);
  // A readable flat receipt for another input remains identifiable and does not block migration.
  const unrelated={...args,prompt:'Different source model'};
  const unrelatedOld=await legacyReceipt(unrelated,{phase:'submitting'});
  let submits=0,downloads=0;
  const provider={submit:async()=>{submits++;return 'unexpected';},retrieve:async requestId=>{
    assert.equal(requestId,'legacy-request-41');downloads++;return bytes;
  }};
  const job=await recoverableGeneration({...args,revision:'b'.repeat(64),provider,add:successfulAdd});
  assert.equal(job.jobId,jobId(args));
  assert.equal(submits,0);
  assert.equal(downloads,1);
  assert.equal((await readReceipt(args)).attempt,41);
  assert.deepEqual(await fs.readFile(path.join(jobDirectory(args),'legacy-receipt.json')),old.bytes);
  assert.deepEqual(await fs.readFile(path.join(unrelatedOld.directory,'receipt.json')),unrelatedOld.bytes);
  assert.ok((await fs.stat(path.join(jobDirectory(args),'receipt.json'))).size<=16*1024);
});

test('legacy queued invalid response requires confirmation and preserves its paid job id',async t=>{
  const args=await environment(t);
  const retainedResponse='failed-model-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.glb';
  const badBytes=Buffer.from('legacy invalid GLB');
  const old=await legacyReceipt(args,{phase:'queued',requestId:'legacy-invalid',failure:'Malformed GLB',modelSHA256:hash(badBytes),retainedResponse});
  await fs.writeFile(path.join(old.directory,retainedResponse),badBytes);
  let submits=0,downloads=0;
  const provider={submit:async()=>{submits++;return 'unexpected';},retrieve:async id=>{assert.equal(id,'legacy-invalid');downloads++;return fixture();}};
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/Confirm retrying the same request/);
  assert.equal(downloads,0);
  assert.equal((await readReceipt(args)).phase,'invalid-result');
  const job=await recoverableGeneration({...args,revision:'b'.repeat(64),provider,add:successfulAdd,confirmRecovery:async()=>true});
  assert.equal(job.jobId,jobId(args));
  assert.equal(job.requestId,'legacy-invalid');
  assert.equal(submits,0);
  assert.equal(downloads,1);
  assert.deepEqual(await fs.readFile(path.join(jobDirectory(args),retainedResponse)),badBytes);
  assert.deepEqual(await fs.readFile(path.join(jobDirectory(args),'legacy-receipt.json')),old.bytes);
});

test('repeated rejected attempts retain immutable request IDs in individual receipts and bounded active history',async t=>{
  const args=await environment(t);
  let submits=0;
  const provider={submit:async()=>`history-request-${++submits}`,retrieve:async id=>{
    if (id!=='history-request-21') throw new DefinitiveProviderError('rejected '.repeat(900));
    return fixture();
  }};
  for (let attempt=1;attempt<=20;attempt++) {
    await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/rejected/);
    assert.equal((await readReceipt(args)).attempt,attempt);
    assert.ok((await fs.stat(path.join(jobDirectory(args),'receipt.json'))).size<=16*1024);
  }
  const result=await recoverableGeneration({...args,provider,add:successfulAdd});
  assert.equal(result.requestId,'history-request-21');
  const receipt=await readReceipt(args);
  assert.equal(receipt.attempt,21);
  assert.equal(receipt.attemptHistory.length,5);
  for (let attempt=1;attempt<=20;attempt++) {
    const saved=JSON.parse(await fs.readFile(path.join(jobDirectory(args),`attempt-${attempt}.json`),'utf8'));
    assert.equal(saved.phase,'failed');
    assert.equal(saved.attempt,attempt);
    assert.equal(saved.requestId,`history-request-${attempt}`);
  }
});

test('a completed invalid provider response stays held even if its subsequent status reports failure',async t=>{
  const args=await environment(t);
  let submits=0,gets=0;
  const provider={submit:async()=>{submits++;return 'invalid-completed';},retrieve:async()=>{
    if (++gets===1) throw new InvalidCompletedResultError('Missing URL');
    throw new DefinitiveProviderError('Request ended with status FAILED');
  }};
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/Missing URL/);
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/Confirm retrying the same request/);
  assert.equal(gets,1);
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd,confirmRecovery:async()=>true}),/status FAILED/);
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/Confirm retrying the same request/);
  assert.equal((await readReceipt(args)).phase,'invalid-result');
  assert.equal(submits,1);
  assert.equal(gets,2);
});

test('queue provider distinguishes an invalid completed result from a rejected submission',async()=>{
  const invalidResponses=[()=>new Response('broken json'),()=>Response.json({}),()=>new Response('',{status:422})];
  for (const invalid of invalidResponses) {
    const provider=createRodinProvider('test-key',async (url)=>{
      if (url.endsWith('/rodin')) return Response.json({request_id:'completed-result'});
      if (url.endsWith('/status')) return Response.json({status:'COMPLETED'});
      if (url.endsWith('/completed-result')) return invalid();
      assert.fail('Unexpected download');
    });
    const requestId=await provider.submit('model');
    await assert.rejects(provider.retrieve(requestId,()=>{}),InvalidCompletedResultError);
  }
  const provider=createRodinProvider('test-key',async ()=>new Response('',{status:401}));
  await assert.rejects(provider.submit('model'),DefinitiveProviderError);
  for (const status of [408,409,499,503]) {
    const ambiguous=createRodinProvider('test-key',async()=>new Response('',{status}));
    await assert.rejects(ambiguous.submit('model'),error=>{
      assert.ok(!(error instanceof DefinitiveProviderError));
      assert.match(error.message,new RegExp(`HTTP ${status}`));
      return true;
    });
  }
});

test('simultaneous attempts for a single scope across revisions cannot submit twice',async t=>{
  const args=await environment(t);
  let submits=0,start,finish;
  const entered=new Promise(resolve=>{start=resolve;});
  const release=new Promise(resolve=>{finish=resolve;});
  const provider={submit:async()=>{if (++submits!==1) throw new Error('Unexpected duplicate submission');start();await release;return 'one-request';},retrieve:async()=>fixture()};
  const first=recoverableGeneration({...args,provider,add:successfulAdd});
  await Promise.race([entered,first.then(()=>assert.fail('Submission did not enter'))]);
  try {
    await assert.rejects(recoverableGeneration({...args,revision:'b'.repeat(64),provider,add:successfulAdd}),/already in progress/);
  } finally { finish(); }
  await first;
  assert.equal(submits,1);
});


test('legacy HTTP 422 after a completed result does not authorize a replacement submission',async t=>{
  const args=await environment(t);
  await legacyReceipt(args,{phase:'failed',requestId:'prior-completed',failure:'Provider request failed (HTTP 422).'});
  const provider={submit:async()=>assert.fail('Must not submit a replacement'),retrieve:async()=>assert.fail('Retry was not confirmed')};
  await assert.rejects(recoverableGeneration({...args,revision:'b'.repeat(64),provider,add:successfulAdd}),/Confirm retrying the same request/);
  const receipt=await readReceipt(args);
  assert.equal(receipt.phase,'invalid-result');
  assert.equal(receipt.requestId,'prior-completed');
});

test('a lost result response after completion cannot turn into a replacement charge on later provider failure',async t=>{
  const args=await environment(t);
  let submits=0,gets=0;
  const provider={submit:async()=>{submits++;return 'completed-with-interruption';},retrieve:async(_id,_progress,onCompleted)=>{
    if (++gets===1) {
      await onCompleted();
      throw new Error('Result response lost');
    }
    throw new DefinitiveProviderError('Provider request ended with status FAILED.');
  }};
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/Result response lost/);
  assert.equal((await readReceipt(args)).completedResult,true);
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/status FAILED/);
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/Confirm retrying the same request/);
  assert.equal(submits,1);
  assert.equal(gets,2);
});


test('legacy 409 and 499 submission failures remain unconfirmed across scene revisions',async t=>{
  const args=await environment(t);
  const provider={submit:async()=>assert.fail('An ambiguous submission must never be replaced'),retrieve:async()=>assert.fail('No saved provider ID')};
  for (const status of [409,499]) {
    const old={...args,prompt:`Legacy model ${status}`};
    const legacy=await legacyReceipt(old,{phase:'failed',failure:`Provider request failed (HTTP ${status}).`});
    await assert.rejects(recoverableGeneration({...old,revision:'b'.repeat(64),provider,add:successfulAdd}),/previous submission was not confirmed/);
    await assert.rejects(recoverableGeneration({...old,revision:'c'.repeat(64),provider,add:successfulAdd}),/no second request was sent/);
    assert.equal((await readReceipt(old)).phase,'submitting');
    assert.deepEqual(await fs.readFile(path.join(jobDirectory(old),'legacy-receipt.json')),legacy.bytes);
  }
});

test('legacy queued request retains its identity after an interrupted GET and later terminal failure',async t=>{
  const args=await environment(t);
  await legacyReceipt(args,{phase:'queued',requestId:'legacy-possibly-completed'});
  let gets=0;
  const provider={submit:async()=>assert.fail('Legacy paid request must not be replaced'),retrieve:async requestId=>{
    assert.equal(requestId,'legacy-possibly-completed');
    if (++gets===1) throw new Error('Connection lost');
    throw new DefinitiveProviderError('Provider request ended with status FAILED.');
  }};
  await assert.rejects(recoverableGeneration({...args,provider,add:successfulAdd}),/Connection lost/);
  const migrated=await readReceipt(args);
  assert.equal(migrated.replacementUncertain,true);
  assert.equal(migrated.completedResult,undefined);
  await assert.rejects(recoverableGeneration({...args,revision:'b'.repeat(64),provider,add:successfulAdd}),/status FAILED/);
  await assert.rejects(recoverableGeneration({...args,revision:'c'.repeat(64),provider,add:successfulAdd}),/Confirm retrying the same request/);
  assert.equal((await readReceipt(args)).phase,'invalid-result');
  assert.equal(gets,2);
});

test('legacy failed receipt with a saved request ID never authorizes a replacement without known completion state',async t=>{
  const args=await environment(t);
  await legacyReceipt(args,{phase:'failed',requestId:'legacy-paid-status',failure:'Provider request ended with status FAILED.'});
  const provider={submit:async()=>assert.fail('Must not submit a replacement'),retrieve:async()=>assert.fail('Retry was not confirmed')};
  await assert.rejects(recoverableGeneration({...args,revision:'b'.repeat(64),provider,add:successfulAdd}),/Confirm retrying the same request/);
  const receipt=await readReceipt(args);
  assert.equal(receipt.phase,'invalid-result');
  assert.equal(receipt.replacementUncertain,true);
  assert.equal(receipt.requestId,'legacy-paid-status');
  assert.equal(receipt.completedResult,undefined);
});

test('framed GLBs with out-of-bounds accessor or view are retained without publication or replacement POST',async t=>{
  const args=await environment(t);
  for (const [index,change] of [doc=>{ doc.accessors[0].count=4; },doc=>{ doc.bufferViews[0].byteLength=40; }].entries()) {
    const malformed={...args,prompt:`Malformed geometry ${index}`};
    const bytes=fixture(change);
    // The old envelope/POSITION verification would have accepted these bytes.
    assert.doesNotThrow(()=>verifyEmbeddedGlb(bytes));
    let submits=0,gets=0,publications=0;
    const provider={submit:async()=>{submits++;return `invalid-geometry-${index}`;},retrieve:async()=>{gets++;return bytes;}};
    const add=async()=>{publications++;assert.fail('Malformed geometry must not be published');};
    await assert.rejects(recoverableGeneration({...malformed,provider,add}),/Invalid (accessor|bufferView) byte range/);
    const held=await readReceipt(malformed);
    assert.equal(held.phase,'invalid-result');
    assert.equal(held.requestId,`invalid-geometry-${index}`);
    assert.deepEqual(await fs.readFile(path.join(jobDirectory(malformed),held.retainedResponse)),bytes);
    await assert.rejects(recoverableGeneration({...malformed,revision:'b'.repeat(64),provider,add}),/Confirm retrying the same request/);
    assert.equal(gets,1);
    await assert.rejects(recoverableGeneration({...malformed,revision:'c'.repeat(64),provider,add,confirmRecovery:async()=>true}),/Invalid (accessor|bufferView) byte range/);
    assert.equal(submits,1);
    assert.equal(gets,2);
    assert.equal(publications,0);
    assert.equal((await readReceipt(malformed)).phase,'invalid-result');
  }
});

test('a finite POSITION accessor without a complete triangle remains a held provider result', async t => {
  const args = await environment(t);
  const bytes = fixture(doc => { doc.accessors[0].count = 2; });
  let submissions = 0;
  const provider = { submit: async () => { submissions++; return 'incomplete-surface'; }, retrieve: async () => bytes };
  const add = async () => assert.fail('Incomplete surface must not be published');
  await assert.rejects(recoverableGeneration({...args,provider,add}), /incomplete triangle surface/);
  assert.equal((await readReceipt(args)).phase,'invalid-result');
  await assert.rejects(recoverableGeneration({...args,revision:'b'.repeat(64),provider,add}), /Confirm retrying the same request/);
  assert.equal(submissions,1);
});
