/**
 * Non-GUI sanity check. Requires every lib module that does NOT depend on Electron and exercises the
 * pure logic (model adapters, GLB-url extraction, provider registry availability). It deliberately
 * does NOT touch keyStore.js or main.js, which `require('electron')` and only run inside Electron.
 *
 * Run: node scripts/check.mjs   (or: npm run check)
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let failures = 0;
function ok(label) {
  console.log(`  ok  ${label}`);
}
function fail(label, err) {
  failures++;
  console.error(`  FAIL ${label}: ${err instanceof Error ? err.message : err}`);
}
function expect(cond, label) {
  if (cond) ok(label);
  else fail(label, 'assertion false');
}

console.log('--- 3D Model Creator: non-GUI lib check ---');

// 1) falModels
try {
  const { MODELS, MODEL_KEYS, scanForGlbUrl } = require(path.join(root, 'lib', 'falModels.js'));
  expect(MODEL_KEYS.join(',') === 'tripo,rodin,hunyuan', 'falModels: three models present');
  expect(MODELS.tripo.modelId === 'tripo3d/tripo/v2.5/image-to-3d', 'falModels: tripo modelId');
  expect(MODELS.rodin.modelId === 'fal-ai/hyper3d/rodin', 'falModels: rodin modelId');
  expect(MODELS.hunyuan.modelId === 'fal-ai/hunyuan3d/v2', 'falModels: hunyuan modelId');

  // buildInput shapes
  const tripoBody = MODELS.tripo.buildInput({ kind: 'image', value: 'data:image/png;base64,AAAA' });
  expect(tripoBody.image_url?.startsWith('data:'), 'falModels: tripo buildInput uses image_url');
  const rodinPrompt = MODELS.rodin.buildInput({ kind: 'prompt', value: 'a buoy' });
  expect(rodinPrompt.prompt === 'a buoy' && rodinPrompt.geometry_file_format === 'glb', 'falModels: rodin prompt body');
  const rodinImg = MODELS.rodin.buildInput({ kind: 'image', value: 'data:image/png;base64,AAAA' });
  expect(Array.isArray(rodinImg.input_image_urls), 'falModels: rodin image body uses input_image_urls[]');
  const hunBody = MODELS.hunyuan.buildInput({ kind: 'image', value: 'data:image/png;base64,AAAA' });
  expect(hunBody.input_image_url?.startsWith('data:'), 'falModels: hunyuan buildInput uses input_image_url');

  // prompt rejected by image-only models
  let threw = false;
  try {
    MODELS.tripo.buildInput({ kind: 'prompt', value: 'x' });
  } catch {
    threw = true;
  }
  expect(threw, 'falModels: tripo rejects prompt source');

  // extractGlbUrl: known path + deep-scan fallback
  expect(
    MODELS.tripo.extractGlbUrl({ model_mesh: { url: 'https://x/y.glb' } }) === 'https://x/y.glb',
    'falModels: extractGlbUrl known path',
  );
  expect(
    scanForGlbUrl({ a: { b: ['https://x/deep.glb?token=1'] } }) === 'https://x/deep.glb?token=1',
    'falModels: scanForGlbUrl deep + query string',
  );
  let scanThrew = false;
  try {
    MODELS.rodin.extractGlbUrl({ nothing: true });
  } catch {
    scanThrew = true;
  }
  expect(scanThrew, 'falModels: extractGlbUrl throws when no url found');
} catch (e) {
  fail('falModels module', e);
}

// 2) providers shared helpers
try {
  const shared = require(path.join(root, 'lib', 'providers', 'shared.js'));
  expect(shared.stripDataUri('data:image/png;base64,ABCD') === 'ABCD', 'shared: stripDataUri');
  expect(shared.imageMime(Buffer.from([0xff, 0xd8, 0xff])) === 'image/jpeg', 'shared: imageMime jpeg');
  expect(shared.imageMime(Buffer.from([0x89, 0x50, 0x4e])) === 'image/png', 'shared: imageMime png');
  expect(shared.critiquePrompt('a buoy').includes('a buoy'), 'shared: critiquePrompt embeds intent');
  let reqThrew = false;
  try {
    shared.requireKey('', 'Test');
  } catch {
    reqThrew = true;
  }
  expect(reqThrew, 'shared: requireKey throws on empty');
} catch (e) {
  fail('providers/shared module', e);
}

// 3) provider modules load + expose capabilities
try {
  const gemini = require(path.join(root, 'lib', 'providers', 'gemini.js'));
  const openai = require(path.join(root, 'lib', 'providers', 'openai.js'));
  const anthropic = require(path.join(root, 'lib', 'providers', 'anthropic.js'));
  expect(gemini.canGenerateImage && gemini.canCritique, 'gemini: image + critique');
  expect(openai.canGenerateImage && openai.canCritique, 'openai: image + critique');
  expect(anthropic.canGenerateImage === false && anthropic.canCritique, 'anthropic: critique only');
  expect(typeof gemini.generateImage === 'function' && typeof gemini.critiqueImage === 'function', 'gemini: fns present');
  expect(typeof anthropic.critiqueImage === 'function' && anthropic.generateImage === undefined, 'anthropic: no generateImage');
} catch (e) {
  fail('provider modules', e);
}

// 4) provider registry availability is driven by the present-keys Set
try {
  const reg = require(path.join(root, 'lib', 'providers', 'index.js'));
  const noKeys = new Set();
  expect(reg.availableImageProviders(noKeys).length === 0, 'registry: no keys => no image providers');
  expect(reg.availableCritiqueProviders(noKeys).length === 0, 'registry: no keys => no critique providers');

  const gemOnly = new Set(['GEMINI']);
  expect(
    reg.availableImageProviders(gemOnly).map((p) => p.name).join(',') === 'gemini',
    'registry: GEMINI => gemini image provider',
  );
  const anthOnly = new Set(['ANTHROPIC']);
  expect(reg.availableImageProviders(anthOnly).length === 0, 'registry: ANTHROPIC cannot generate images');
  expect(
    reg.availableCritiqueProviders(anthOnly).map((p) => p.name).join(',') === 'anthropic',
    'registry: ANTHROPIC => anthropic critique provider',
  );
  const all = new Set(['GEMINI', 'OPENAI', 'ANTHROPIC']);
  expect(reg.availableCritiqueProviders(all).length === 3, 'registry: all keys => 3 critique providers');
} catch (e) {
  fail('provider registry', e);
}

// 4b) @fal-ai/client is installed and exposes the API we use (upload-then-subscribe)
try {
  const { createFalClient } = require('@fal-ai/client');
  expect(typeof createFalClient === 'function', 'fal-client: createFalClient present');
  const c = createFalClient({ credentials: 'test-only-not-real' });
  expect(typeof c.subscribe === 'function', 'fal-client: client.subscribe present');
  expect(typeof (c.storage && c.storage.upload) === 'function', 'fal-client: client.storage.upload present');
  expect(typeof Blob === 'function', 'fal-client: Blob available in this runtime (for uploads)');
} catch (e) {
  fail('@fal-ai/client', e);
}

// 5) falClient + concept + critique modules load and reject missing keys cleanly
try {
  const falClient = require(path.join(root, 'lib', 'falClient.js'));
  expect(
    typeof falClient.generate === 'function' &&
      typeof falClient.downloadToBuffer === 'function' &&
      typeof falClient.decodeDataUri === 'function',
    'falClient: exports',
  );

  // decodeDataUri: round-trips a base64 data URI and rejects a non-data URI.
  const dec = falClient.decodeDataUri('data:image/png;base64,' + Buffer.from('hi').toString('base64'));
  expect(dec.mime === 'image/png' && dec.buffer.toString() === 'hi', 'falClient: decodeDataUri decodes mime + bytes');
  let badUri = false;
  try {
    falClient.decodeDataUri('https://example.com/x.png');
  } catch {
    badUri = true;
  }
  expect(badUri, 'falClient: decodeDataUri rejects a non-data URI (no silent passthrough to fal)');

  // Missing key must reject BEFORE creating a client / uploading / any network call.
  let noKey = false;
  await falClient
    .generate({ modelKey: 'tripo', source: { kind: 'image', value: 'data:image/png;base64,AAAA' }, falKey: '' })
    .catch(() => {
      noKey = true;
    });
  expect(noKey, 'falClient: rejects missing falKey before any upload/network call');

  // Unknown model must reject before any network call too.
  let badModel = false;
  await falClient
    .generate({ modelKey: 'nope', source: { kind: 'prompt', value: 'x' }, falKey: 'k' })
    .catch(() => {
      badModel = true;
    });
  expect(badModel, 'falClient: rejects unknown model key');

  const { generateConcept } = require(path.join(root, 'lib', 'concept.js'));
  let conceptNoProv = false;
  await generateConcept({ prompt: 'x', keys: {} }).catch(() => {
    conceptNoProv = true;
  });
  expect(conceptNoProv, 'concept: rejects when no image provider key present');

  const { critiqueAll } = require(path.join(root, 'lib', 'critique.js'));
  let critNoProv = false;
  await critiqueAll({ buffer: Buffer.from([]), intent: '', keys: {} }).catch(() => {
    critNoProv = true;
  });
  expect(critNoProv, 'critique: rejects when no critique provider key present');
} catch (e) {
  fail('orchestration modules', e);
}

console.log(failures === 0 ? '\nAll lib checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
