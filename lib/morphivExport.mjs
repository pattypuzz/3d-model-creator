/** Explicit user-requested exports of an exact semantic revision. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { promisify } from 'node:util';
import sharp from 'sharp';
import growth from './plantGrowth.js';
import geometry from './plantGeometry.js';
import enhancement from './plantEnhancement.js';

const run = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const root = path.dirname(fileURLToPath(import.meta.url));
const hold = 'Source identity, appearance, optical fidelity and physical-device use require review.';
const MAX_COMPACT_INPUT_BYTES = 128 * 1024 * 1024;
const EXACT_DELIVERY_PROFILES = new Set(['meshopt-exact', 'exact-image-dedup', 'exact-image-dedup+meshopt-exact']);
let compactWorkerActive = false;

function desktopGlb(master) {
  const { json, remaining } = enhancement.parseGlb(master);
  for (const item of [...(json.nodes ?? []), ...(json.materials ?? [])]) {
    if (!item.extras) continue;
    delete item.extras.morphivComponentId;
    delete item.extras.morphivMaterialId;
    if (!Object.keys(item.extras).length) delete item.extras;
  }
  // Preserve every accessor, material and embedded binary byte. The standalone
  // GLB can be imported as a new source; semantic history lives in its archive.
  return enhancement.encodeGlb(json, remaining);
}

async function compactDesktopGlb(standard, directory) {
  if (standard.length > MAX_COMPACT_INPUT_BYTES || compactWorkerActive) {
    return { status: 'unavailable', reason: 'Compact compression resource limit; the standard GLB is available.' };
  }
  let result;
  compactWorkerActive = true;
  try {
    result = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./morphivDeliveryWorker.mjs', import.meta.url), { workerData: { bytes: standard } });
      let message;
      let workerError;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        worker.terminate().catch(reject);
      }, 120000);
      worker.once('message', result => { message = result; });
      worker.once('error', error => { workerError = error; });
      worker.once('exit', code => {
        clearTimeout(timer);
        if (timedOut) reject(new Error('Compact GLB compression timed out.'));
        else if (workerError) reject(workerError);
        else if (code !== 0 || !message) reject(new Error(`Compact GLB worker exited without a result (${code}).`));
        else if (message.error) reject(new Error(message.error));
        else resolve(message);
      });
    });
  } catch (error) {
    return { status: 'unavailable', reason: error.message };
  } finally {
    compactWorkerActive = false;
  }
  const receipt = result.receipt;
  if (!receipt?.accepted) return { status: 'unchanged', reason: receipt?.reason ?? 'No verified byte savings.' };
  const compact = Buffer.from(result.bytes ?? []);
  if (!EXACT_DELIVERY_PROFILES.has(receipt.profile) || !receipt.lossless || !receipt.accessorExact || receipt.requiresVisualGate || compact.length >= standard.length ||
      receipt.sourceSha256 !== sha(standard) || receipt.candidateSha256 !== sha(compact)) {
    return { status: 'unavailable', reason: 'Exact compression verification did not pass.' };
  }
  const file = 'model-compact.glb';
  const pending = path.join(directory, `${file}.pending`);
  try {
    await fs.writeFile(pending, compact, { flag: 'wx', mode: 0o600 });
    await fs.rename(pending, path.join(directory, file));
  } catch (error) {
    // This is a private, newly created staging directory owned by this export.
    // Failure of the optional companion must leave the ordinary GLB available.
    await fs.unlink(pending).catch(() => {});
    return { status: 'unavailable', reason: `Compact copy could not be saved: ${error.message}` };
  }
  const imageDedup = receipt.dedup ?? (receipt.profile === 'exact-image-dedup' ? receipt : null);
  return { status: 'saved', file, profile: receipt.profile, bytes: compact.length, sha256: sha(compact),
    sourceSha256: sha(standard), byteSavings: standard.length - compact.length, requiredExtensions: receipt.requiredExtensions,
    verification: {
      lossless: receipt.lossless, accessorExact: receipt.accessorExact,
      meshoptViews: (receipt.meshopt ?? receipt).geometry?.length ?? 0,
      imageDedup: imageDedup ? { verifiedViews: imageDedup.verifiedViews, duplicates: imageDedup.duplicates,
        sourceBytes: imageDedup.sourceBytes, candidateBytes: imageDedup.candidateBytes } : null,
    } };
}

async function verifyPng(input) {
  if (!(input instanceof Uint8Array) || input.byteLength === 0 || input.byteLength > 64 * 1024 * 1024) throw new Error('Invalid captured PNG.');
  const bytes = Buffer.from(input);
  const decoder = sharp(bytes, { failOn: 'error', limitInputPixels: 4096 * 4096 });
  const metadata = await decoder.metadata();
  if (metadata.format !== 'png' || !metadata.hasAlpha || metadata.width < 16 || metadata.height < 16 || metadata.width > 4096 || metadata.height > 4096) throw new Error('Capture must be a transparent PNG up to 4096 pixels per side.');
  const { data, info } = await decoder.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let transparent = false, occupied = false;
  for (let i = 3; i < data.length; i += info.channels) {
    transparent ||= data[i] === 0;
    occupied ||= data[i] > 0;
  }
  if (!transparent || !occupied) throw new Error('Capture must contain both model pixels and transparent background.');
  return { bytes, width: metadata.width, height: metadata.height };
}

async function nativeExport(master, directory) {
  const sourceBytes = await fs.readFile(master);
  const { json } = enhancement.parseGlb(sourceBytes);
  if (json.animations?.length || json.skins?.length || json.meshes.some(mesh => mesh.primitives.some(primitive => primitive.targets?.length || (primitive.mode !== undefined && primitive.mode !== 4)))) {
    throw new Error('Static AR export requires triangle meshes without skinning, morph targets or animation. Use Animation Studio for reviewed animated exports.');
  }
  try { growth.assertArVertexColorCompatibility(sourceBytes); }
  catch (error) { throw new Error(`Native vertex-color verification is unavailable for this scene: ${error.message}`); }
  try { await growth.checkResources(); }
  catch (error) {
    if (error.message.startsWith('The Mac is busy.')) throw new Error('The Mac is busy. Try Mobile AR export again when CPU and memory headroom recover.');
    throw error;
  }
  const output = path.join(directory, 'unverified.usdz');
  const evidence = path.join(directory, 'native-evidence.json');
  const worker = path.join(root, 'plant-worker', 'morphiv_ar_export.py').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  const blender = await geometry.localBlender();
  try {
    await run(blender, ['-b','-t','4','--python-exit-code','7','--python',worker,'--',master,output,evidence], { timeout: 240000, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    const detail = await fs.readFile(evidence, 'utf8').then(JSON.parse).catch(() => null);
    throw new Error(detail?.reason || `Native conversion failed: ${String(error.stderr || error.message).slice(-1000)}`);
  }
  const proof = JSON.parse(await fs.readFile(evidence, 'utf8'));
  const bytes = await fs.readFile(output);
  if (!proof.verified || proof.sourceSHA256 !== sha(sourceBytes) || proof.usdzSHA256 !== sha(bytes) || !proof.alphaVerified) throw new Error('Native conversion failed source-bound geometry or alpha checks.');
  let checker;
  try { checker = await run('/usr/bin/usdchecker', ['--arkit',output], { timeout: 60000, maxBuffer: 1024 * 1024 }); }
  catch (error) { throw new Error(`USDZ ARKit structural validation failed: ${String(error.stderr || error.stdout || error.message).slice(-1000)}`); }
  const published = path.join(directory, 'model.usdz');
  await fs.rename(output, published);
  return { path: published, sha256: sha(bytes), bytes: bytes.length, evidence: { ...proof, geometryVerification: 'Blender USD round-trip', structure: checker.stdout.trim(), physicalDevice: 'unverified', opticalQuality: 'review-required' } };
}

export async function exportMorphiv(snapshot, destination, format, pngBytes) {
  if (!['glb','usdz','png'].includes(format) || !snapshot.preview.bytes) throw new Error('Select model geometry and a supported output.');
  const captured = format === 'png' ? await verifyPng(pngBytes) : null;
  const parent = await fs.realpath(destination);
  if (!(await fs.stat(parent)).isDirectory()) throw new Error('Choose an output folder.');
  const id = randomUUID();
  const publishedDirectory = path.join(parent, `morphiv-export-${id}`);
  const directory = path.join(parent, `.morphiv-export-${id}.pending`);
  await fs.mkdir(directory, { mode: 0o700 });
  const master = path.join(directory, 'master.glb');
  const bytes = Buffer.from(snapshot.preview.bytes);
  // Every export is bound to the exact local GLB from which it was produced.
  try {
    await fs.writeFile(master, bytes, { flag: 'wx', mode: 0o600 });
    let output;
    if (format === 'glb') {
      const file = path.join(directory,'model.glb');
      const standard = desktopGlb(bytes);
      await fs.writeFile(file, standard, { flag:'wx', mode:0o600 });
      const compact = await compactDesktopGlb(standard, directory);
      output = { path: file, sha256: sha(standard), bytes: standard.length, evidence: { format:'glTF 2.0', profile:'full-detail standard GLB', source:'exact master binary; editor-only identity tags removed', compact } };
    }
    if (format === 'usdz') output = await nativeExport(master, directory);
    if (captured) {
      const file = path.join(directory, 'cutout.png');
      await fs.writeFile(file, captured.bytes, { flag: 'wx', mode: 0o600 });
      output = { path: file, sha256: sha(captured.bytes), bytes: captured.bytes.length, evidence: { width: captured.width, height: captured.height, alpha: true, source: 'editor-provided viewport capture', captureVerification: 'format-and-transparency-only' } };
    }
    const receiptPath = path.join(directory, 'receipt.json');
    await fs.writeFile(receiptPath, JSON.stringify({ schema: 1, semanticRevision: snapshot.document.revision, masterSHA256: sha(bytes), format, output: { ...output, path: path.basename(output.path) }, hold }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(directory, publishedDirectory);
    return { path: path.join(publishedDirectory,path.basename(output.path)), receiptPath: path.join(publishedDirectory,'receipt.json'), bytes: output.bytes, evidence: output.evidence };
  } catch (error) {
    // Remove only files generated by this invocation. A converter that leaves
    // unknown diagnostic files retains its hidden staging folder for inspection.
    for (const file of ['master.glb','model.glb','model-compact.glb','unverified.usdz','model.usdz','cutout.png','receipt.json','native-evidence.json']) {
      await fs.unlink(path.join(directory,file)).catch(() => {});
    }
    await fs.rmdir(directory).catch(() => {});
    throw error;
  }
}
