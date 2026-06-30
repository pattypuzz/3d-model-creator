/**
 * Non-GUI sanity check. Requires every lib module that does NOT depend on Electron and exercises the
 * pure logic (model adapters, GLB-url extraction, provider registry availability). It deliberately
 * does NOT touch keyStore.js or main.js, which `require('electron')` and only run inside Electron.
 *
 * Run: node scripts/check.mjs   (or: npm run check)
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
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

// 6) optimize: builds a dense GLB, optimizes it, and confirms simplification + meshopt output.
try {
  const { Document, NodeIO } = require('@gltf-transform/core');
  const { ALL_EXTENSIONS } = require('@gltf-transform/extensions');
  const { MeshoptDecoder } = require('meshoptimizer');
  // optimize.mjs is ES-only; import it dynamically (matches how main.js loads it).
  const { pathToFileURL } = await import('node:url');
  const { optimizeGlb, DEFAULTS } = await import(pathToFileURL(path.join(root, 'lib', 'optimize.mjs')).href);

  expect(typeof optimizeGlb === 'function', 'optimize: optimizeGlb exported');
  expect(
    DEFAULTS.simplify === true && DEFAULTS.simplifyError === 0.0015 && DEFAULTS.textureSize === 256 && DEFAULTS.compress === 'meshopt',
    'optimize: defaults = simplify/0.0015/256/meshopt',
  );

  // Build a dense UV sphere (~18k tris).
  const doc = new Document();
  const buffer = doc.createBuffer();
  const seg = 96, rings = 96;
  const positions = [], indices = [];
  for (let y = 0; y <= rings; y++)
    for (let x = 0; x <= seg; x++) {
      const u = x / seg, v = y / rings, th = u * Math.PI * 2, ph = v * Math.PI;
      positions.push(Math.sin(ph) * Math.cos(th), Math.cos(ph), Math.sin(ph) * Math.sin(th));
    }
  for (let y = 0; y < rings; y++)
    for (let x = 0; x < seg; x++) {
      const a = y * (seg + 1) + x, b = a + seg + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  const pos = doc.createAccessor().setType('VEC3').setArray(new Float32Array(positions)).setBuffer(buffer);
  const idx = doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(indices)).setBuffer(buffer);
  const prim = doc.createPrimitive().setAttribute('POSITION', pos).setIndices(idx);
  doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(prim)));
  const rawBytes = Buffer.from(await new NodeIO().registerExtensions(ALL_EXTENSIONS).writeBinary(doc));

  const res = await optimizeGlb(rawBytes);
  expect(res.after.triangles < res.before.triangles * 0.5, 'optimize: simplified to <50% of triangles');
  expect(res.after.bytes < res.before.bytes, 'optimize: output is smaller than input');

  // Confirm the optimized output is meshopt-compressed and re-readable.
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const out = await io.readBinary(new Uint8Array(res.bytes));
  const exts = out.getRoot().listExtensionsUsed().map((x) => x.extensionName);
  expect(exts.includes('EXT_meshopt_compression'), 'optimize: output uses EXT_meshopt_compression');
} catch (e) {
  fail('optimize module', e);
}

// 7) library: listing (sort + raw flag + skip non-glb) and path-traversal guards.
try {
  const lib = require(path.join(root, 'lib', 'library.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-check-'));
  const out = path.join(tmp, 'out');
  const other = path.join(tmp, 'other');
  fs.mkdirSync(out);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(out, 'alpha.glb'), 'glTF');
  fs.writeFileSync(path.join(out, 'beta.glb'), 'glTFglTF');
  fs.writeFileSync(path.join(out, 'gamma.raw.glb'), 'glTF');
  fs.writeFileSync(path.join(out, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(other, 'outside.glb'), 'x');
  const now = Date.now() / 1000;
  fs.utimesSync(path.join(out, 'alpha.glb'), now - 30, now - 30);
  fs.utimesSync(path.join(out, 'gamma.raw.glb'), now - 20, now - 20);
  fs.utimesSync(path.join(out, 'beta.glb'), now - 5, now - 5);

  const models = await lib.listModels(out);
  expect(models.length === 3, 'library: lists 3 GLBs (txt skipped)');
  expect(models[0].name === 'beta.glb', 'library: newest-first sort');
  expect(models.find((m) => m.name === 'gamma.raw.glb')?.raw === true, 'library: *.raw.glb flagged raw');
  expect(models.find((m) => m.name === 'alpha.glb')?.raw === false, 'library: normal glb not flagged raw');
  expect(typeof models[0].sizeKB === 'number' && models[0].sizeKB >= 1, 'library: sizeKB numeric');

  expect(await lib.listModels(path.join(tmp, 'missing')).then((m) => m.length === 0), 'library: missing dir => empty list');

  // guards
  expect(lib.isInsideDir(out, path.join(out, 'x.glb')) === true, 'library: isInsideDir accepts in-dir');
  expect(lib.isInsideDir(out, path.join(other, 'x.glb')) === false, 'library: isInsideDir rejects out-of-dir');
  expect(lib.isInsideDir(out, path.join(out, '..', 'other', 'x.glb')) === false, 'library: isInsideDir rejects ../ traversal');

  let outsideThrew = false;
  try {
    await lib.deleteModel(out, path.join(other, 'outside.glb'));
  } catch {
    outsideThrew = true;
  }
  expect(outsideThrew, 'library: deleteModel rejects path outside output dir');

  let nonGlbThrew = false;
  try {
    await lib.deleteModel(out, path.join(out, 'notes.txt'));
  } catch {
    nonGlbThrew = true;
  }
  expect(nonGlbThrew, 'library: deleteModel rejects non-GLB');

  await lib.deleteModel(out, path.join(out, 'alpha.glb'));
  const after = await lib.listModels(out);
  expect(after.length === 2 && !after.some((m) => m.name === 'alpha.glb'), 'library: deleteModel removes an in-dir GLB');

  // debounce: a burst of calls coalesces into ONE trailing call; cancel() prevents firing.
  let calls = 0;
  const d = lib.debounce(() => { calls += 1; }, 40);
  d(); d(); d(); // burst
  expect(calls === 0, 'library: debounce does not fire synchronously');
  await new Promise((r) => setTimeout(r, 90));
  expect(calls === 1, 'library: debounce coalesces a burst into one call');
  const d2 = lib.debounce(() => { calls += 1; }, 40);
  d2();
  d2.cancel();
  await new Promise((r) => setTimeout(r, 90));
  expect(calls === 1, 'library: debounce.cancel() prevents a pending call');

  // USDZ sibling-path derivation + guard (mirrors the saveUsdz handler in main.js).
  const glbInDir = path.join(out, 'beta.glb');
  expect(glbInDir.replace(/\.glb$/i, '.usdz') === path.join(out, 'beta.usdz'), 'usdz: .glb→.usdz sibling path');
  expect(lib.isInsideDir(out, glbInDir) === true, 'usdz: saveUsdz guard accepts in-dir .glb');
  expect(lib.isInsideDir(out, path.join(other, 'x.glb')) === false, 'usdz: saveUsdz guard rejects out-of-dir');

  fs.rmSync(tmp, { recursive: true, force: true });
} catch (e) {
  fail('library module', e);
}

// 8) version: the update-banner semver-gt compare.
try {
  const { isNewer, parseVersion } = require(path.join(root, 'lib', 'version.js'));
  expect(JSON.stringify(parseVersion('v1.2.3')) === JSON.stringify([1, 2, 3]), 'version: parse strips leading v');
  expect(JSON.stringify(parseVersion('1.4')) === JSON.stringify([1, 4, 0]), 'version: missing patch → 0');
  expect(JSON.stringify(parseVersion('2.0.0-beta.1')) === JSON.stringify([2, 0, 0]), 'version: strips pre-release suffix');
  expect(isNewer('1.0.1', '1.0.0') === true, 'version: 1.0.1 > 1.0.0');
  expect(isNewer('1.1.0', '1.0.9') === true, 'version: 1.1.0 > 1.0.9 (not lexical)');
  expect(isNewer('2.0.0', '1.9.9') === true, 'version: 2.0.0 > 1.9.9');
  expect(isNewer('1.0.0', '1.0.0') === false, 'version: equal is not newer');
  expect(isNewer('1.0.0', '1.0.1') === false, 'version: older is not newer');
  expect(isNewer('v1.2.0', '1.1.5') === true, 'version: tolerates a leading v on either side');
  expect(isNewer('', '1.0.0') === false, 'version: junk input does not falsely report newer');
} catch (e) {
  fail('version module', e);
}

console.log(failures === 0 ? '\nAll lib checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
