/** Versioned, local-only export of the currently accepted workspace asset. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { normalizeCutoutExport, renderCutoutExport } = require('./cutoutExport');
const { parseGlb, hasReviewedCutoutLineage, hasConfirmedBase, needsBaseReview } = require('./plantEnhancement');
const run = promisify(execFile);
const SHA256 = bytes => createHash('sha256').update(bytes).digest('hex');
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_BYTES = 256 * 1024 * 1024;
// Owner-controlled internal catalog pipeline, copied byte-for-byte from pattypuzz/iscape-catalog-platform.
const CONVERTER_SOURCE = { repository: 'iscape-catalog-platform', commit: '23544c80', sourcePath: 'pipelines/assets/glb-to-usdz/blender_glb2usdz.py', sha256: '457c1d24e5799cfbc516bdf45d81e6d461a3206d480aa3d0431a0860461abe5d', license: 'iScape internal owner-authorized code' };
function workerPath(name) {
  return path.join(__dirname, 'plant-worker', name).replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

async function executable(candidates, message) {
  for (const candidate of candidates.filter(Boolean)) {
    try { await fs.access(candidate, require('node:fs').constants.X_OK); return candidate; }
    catch { /* The candidate is unavailable. */ }
  }
  throw new Error(message);
}

async function availableMemory() {
  if (process.platform !== 'darwin') return os.freemem();
  try {
    const { stdout } = await run('/usr/bin/vm_stat', [], { timeout: 3000, maxBuffer: 64 * 1024 });
    const pageSize = Number(/page size of (\d+) bytes/.exec(stdout)?.[1]);
    const pages = ['free', 'inactive', 'speculative'].map(name =>
      Number(new RegExp(`^Pages ${name}:\\s*(\\d+)\\.`, 'm').exec(stdout)?.[1]));
    if (pageSize > 0 && pages.every(Number.isFinite)) return pages.reduce((sum, count) => sum + count, 0) * pageSize;
  } catch { /* Fall back to the conservative kernel free-memory count. */ }
  return os.freemem();
}

async function verifyResources() {
  const sample = () => os.cpus().reduce((total, cpu) => ({
    idle: total.idle + cpu.times.idle,
    total: total.total + Object.values(cpu.times).reduce((sum, value) => sum + value, 0),
  }), { idle: 0, total: 0 });
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    const before = sample();
    await new Promise(resolve => setTimeout(resolve, 400));
    const after = sample();
    if ((after.idle - before.idle) / Math.max(1, after.total - before.total) >= 0.5 && await availableMemory() >= 16 * 1024 ** 3) return;
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error('The Mac remained busy for five minutes. GLB is available; retry AR conversion when headroom recovers.');
}

async function prepareAr(options, manifest, acceptedVersion) {
  const provenance = manifest.provenance || {};
  const reference = options.referenceUsdzPath || provenance.arReferencePath;
  if (!reference && provenance.arReferenceError) throw new Error('Paired catalog AR reference could not be imported: ' + provenance.arReferenceError);
  if (!reference) throw new Error('AR export needs the exact existing catalog _ar.usdz to preserve real-world scale and pivot.');
  const referencePath = await fs.realpath(reference);
  const info = await fs.stat(referencePath);
  if (path.extname(referencePath).toLowerCase() !== '.usdz' || !info.isFile() || !info.size || info.size > MAX_BYTES) {
    throw new Error('Choose the corresponding original AR USDZ file under 256 MB.');
  }
  const refBytes = await fs.readFile(referencePath);
  if (manifest.arReference?.sha256 && SHA256(refBytes) !== manifest.arReference.sha256) throw new Error('Original AR reference integrity check failed.');
  const authoredMaterials = new Set(['pbr-maps','pbr-map-attachment','material-split']);
  const seen = new Set();
  let version = acceptedVersion;
  let requireMaterialParity = false;
  while(version && !seen.has(version.versionId)){
    if(authoredMaterials.has(version.recipe)){ requireMaterialParity = true; break; }
    seen.add(version.versionId);
    version = manifest.versions?.find(item=>item.versionId===version.parentVersionId);
  }
  const override = process.env.ISCAPE_PLANT_USDZ_CONVERTER;
  // Material-authored PBR assets retain full texture dimensions through the
  // existing reviewed growth converter. Legacy catalog conversion stays pinned.
  const preserveTextures = !override && requireMaterialParity;
  const converterPath = override || workerPath(preserveTextures ? 'growth_ar_converter.py' : 'catalog_blender_glb2usdz.py');
  await fs.access(converterPath).catch(() => { throw new Error('The configured local USDZ converter is unavailable.'); });
  if (!override && !preserveTextures && SHA256(await fs.readFile(converterPath)) !== CONVERTER_SOURCE.sha256) throw new Error('The bundled catalog converter failed its source integrity check.');
  const blender = await executable([process.env.ISCAPE_PLANT_BLENDER, '/Applications/Blender.app/Contents/MacOS/Blender', '/opt/homebrew/bin/blender', '/usr/local/bin/blender', path.join(os.homedir(), 'Developer', '_tools', 'Blender.app', 'Contents', 'MacOS', 'Blender')], 'Local Blender is unavailable. Install Blender or configure ISCAPE_PLANT_BLENDER for AR export.');
  const checker = await executable(['/usr/bin/usdchecker', '/opt/homebrew/bin/usdchecker'], 'AR export requires the local usdchecker executable.');
  await verifyResources();
  return { blender, checker, converterPath, refBytes, referenceName: path.basename(referencePath), preserveTextures, requireMaterialParity };
}

async function exportAr(prepared, directory, glbPath) {
  const reference = path.join(directory, 'original_ar.usdz');
  const output = path.join(directory, 'accepted_ar.usdz');
  const evidencePath = path.join(directory, 'ar-placement.json');
  await fs.writeFile(reference, prepared.refBytes, { flag: 'wx' });
  await run(prepared.checker, ['--arkit', reference], { timeout: 60000, maxBuffer: 1024 * 1024 });
  const worker = workerPath('export_ar.py');
  await fs.access(worker);
  const args = ['-b', '-t', '4', '--python-exit-code', '7', '--python', worker, '--', prepared.converterPath, reference, glbPath, output, evidencePath, ...(prepared.preserveTextures ? ['preserve-textures'] : []), ...(prepared.requireMaterialParity ? ['require-material-parity'] : [])];
  await run(prepared.blender, args, { timeout: 180000, maxBuffer: 2 * 1024 * 1024 });
  const [checked, evidence, bytes] = await Promise.all([
    run(prepared.checker, ['--arkit', output], { timeout: 60000, maxBuffer: 1024 * 1024 }),
    fs.readFile(evidencePath, 'utf8').then(JSON.parse),
    fs.readFile(output),
  ]);
  if (!bytes.length || !evidence.verifiedPlacement) throw new Error('AR conversion produced no verified placement evidence.');
  return {
    path: output,
    reference,
    sha256: SHA256(bytes),
    bytes: bytes.length,
    originalArSha256: SHA256(prepared.refBytes),
    originalArName: prepared.referenceName,
    converterSha256: SHA256(await fs.readFile(prepared.converterPath)),
    converterSource: process.env.ISCAPE_PLANT_USDZ_CONVERTER ? { source: 'operator-configured override' } : prepared.preserveTextures ? { repository: '3d-model-creator', sourcePath: 'lib/plant-worker/growth_ar_converter.py', policy: 'preserve-original-textures' } : CONVERTER_SOURCE,
    status: 'verified',
    validation: checked.stdout.trim(),
    placement: evidence,
    materialAudit: evidence.nativeMaterialAudit || { status: 'unverified' },
    physicalDevicePlayback: 'unverified',
  };
}

async function pngFromSource(source, destination) {
  if (path.extname(source).toLowerCase() === '.png') {
    const bytes = await fs.readFile(source);
    if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('The accepted PNG has an invalid file signature.');
    await fs.writeFile(destination, bytes, { flag: 'wx' });
  } else {
    await run('/usr/bin/sips', ['-s', 'format', 'png', source, '--out', destination], { timeout: 30000, maxBuffer: 512 * 1024 });
  }
  const png = await fs.readFile(destination);
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || png.length < 33 || !png.subarray(12, 16).equals(Buffer.from('IHDR'))) throw new Error('PNG export could not be validated.');
  const colorType = png[25];
  let transparencyTable = false;
  for (let cursor = 8; cursor + 12 <= png.length;) {
    const length = png.readUInt32BE(cursor);
    if (cursor + 12 + length > png.length) throw new Error('PNG export has a malformed chunk.');
    const type = png.subarray(cursor + 4, cursor + 8).toString('ascii');
    if (type === 'tRNS') transparencyTable = true;
    if (type === 'IEND') break;
    cursor += length + 12;
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), hasAlpha: [4, 6].includes(colorType) || transparencyTable, sha256: SHA256(png), bytes: png.length };
}

async function exportAccepted(workspace, assetId, destination, options = {}) {
  return workspace.enqueue(async () => {
    const { manifest } = await workspace.load(assetId);
    if (manifest.generatedCutout && (!hasReviewedCutoutLineage(manifest,manifest.acceptedVersionId) || !hasConfirmedBase(manifest,manifest.acceptedVersionId))) throw new Error('Review and accept the transparent cutout before exporting a generated plant.');
    const accepted = await workspace.readVersion(assetId, manifest.acceptedVersionId);
    if (manifest.generatedCutout && (!accepted.version.fileName.endsWith('.png') || !accepted.bytes.subarray(0,8).equals(PNG_SIGNATURE) || accepted.bytes[25] !== 6)) throw new Error('Generated plant exports require an RGBA PNG descended from the reviewed cutout.');
    if (manifest.kind==='cutout'&&needsBaseReview(manifest,accepted.version.versionId)&&!hasConfirmedBase(manifest,accepted.version.versionId)) throw new Error('Review and confirm the plant-only base before exporting.');
    const original = await workspace.readVersion(assetId, manifest.originalVersionId);
    const parent = accepted.version.parentVersionId ? await workspace.readVersion(assetId, accepted.version.parentVersionId) : null;
    if (parent && accepted.version.parentSha256 !== parent.version.sha256) throw new Error('Accepted version has a mismatched parent hash.');
    const decision = [...manifest.decisions].reverse().find(item => ['accept', 'rollback'].includes(item.action) && item.versionId === accepted.version.versionId);
    if (!manifest.decisions.some(item => item.acceptedVersionId === accepted.version.versionId)) throw new Error('Save a review decision before exporting.');
    if (accepted.version.versionId !== original.version.versionId && !decision) throw new Error('A candidate must be accepted before exporting it.');
    const extension = path.extname(accepted.version.fileName).toLowerCase();
    if (options.includeUsdz && extension !== '.glb') throw new Error('AR conversion requires the accepted GLB.');
    if (manifest.kind === 'model3d' && !['.glb', '.usdz'].includes(extension)) throw new Error('Unsupported model export type.');
    const cutoutOptions = options.cutout && manifest.kind === 'cutout' ? normalizeCutoutExport(options.cutout) : null;
    const targetParent = await fs.realpath(destination);
    if (!(await fs.stat(targetParent)).isDirectory()) throw new Error('Select an existing local output folder.');
    const workspaceRoot = await fs.realpath(workspace.root);
    const relative = path.relative(workspaceRoot, targetParent);
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Select an output folder outside the managed workspace.');
    const label = String(manifest.catalogRecordId || 'asset').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 96) || 'asset';
    const directory = path.join(targetParent, `plant-${label}-${accepted.version.versionId}-${randomUUID()}`);
    await fs.mkdir(directory, { recursive: false, mode: 0o700 });
    const originalPath = path.join(directory, `original${path.extname(original.version.fileName)}`);
    await fs.writeFile(originalPath, original.bytes, { flag: 'wx' });
    const acceptedSourcePath = path.join(directory, `accepted-source${extension}`);
    await fs.writeFile(acceptedSourcePath, accepted.bytes, { flag: 'wx' });
    let acceptedPath, evidence;
    if (manifest.kind === 'cutout') {
      acceptedPath = path.join(directory, cutoutOptions?.format.startsWith('webp') ? 'accepted.webp' : 'accepted.png');
      if (cutoutOptions && cutoutOptions.compression !== 'preserve') evidence = await renderCutoutExport(acceptedSourcePath, acceptedPath, cutoutOptions);
      else evidence = await pngFromSource(acceptedSourcePath, acceptedPath);
    } else {
      acceptedPath = path.join(directory, `accepted${extension}`);
      if (extension === '.glb') parseGlb(accepted.bytes);
      await fs.writeFile(acceptedPath, accepted.bytes, { flag: 'wx' });
      evidence = { sha256: SHA256(accepted.bytes), bytes: accepted.bytes.length };
    }
    let ar = null, arError = null;
    if (options.includeUsdz) {
      try {
        const arOptions = !options.referenceUsdzPath && manifest.arReference ? { ...options, referenceUsdzPath: await workspace.readArReference(assetId) } : options;
        const preparedAr = await prepareAr(arOptions, manifest, accepted.version);
        ar = await exportAr(preparedAr, directory, acceptedPath);
      } catch (error) {
        arError = String(error.stderr || error.message || error).trim().slice(0, 2000);
        // Label any unsuccessful converter output as unverified. It is never returned as an AR asset.
        const failedPath = path.join(directory, 'accepted_ar.usdz');
        const failed = await fs.stat(failedPath).catch(() => null);
        if (failed?.isFile()) await fs.rename(failedPath, path.join(directory, 'unverified_ar.usdz'));
      }
    }
    const receiptPath = path.join(directory, 'receipt.json');
    const receipt = {
      schema: 1, exportedAt: new Date().toISOString(), assetId, catalogAssetId: manifest.catalogAssetId ?? null,
      catalogRecordId: manifest.catalogRecordId ?? null, plantName: manifest.plantName ?? null, originalName: manifest.name,
      identityReview: manifest.identityReview,
      kind: manifest.kind, source: manifest.provenance ?? null, license: manifest.provenance?.license ?? null,
      placement: manifest.provenance?.placement ?? null,
      originalVersion: original.version, parentVersion: parent?.version ?? null, acceptedVersion: accepted.version,
      decision: decision ?? { action: 'original', versionId: original.version.versionId },
      latestReviewDecision: manifest.decisions.at(-1) ?? null,
      reviewHistory: manifest.decisions,
      files: { original: path.basename(originalPath), acceptedSource: path.basename(acceptedSourcePath), accepted: { name: path.basename(acceptedPath), ...evidence }, ar: ar ? { ...ar, path: path.basename(ar.path), reference: path.basename(ar.reference) } : arError ? { status: 'failed', error: arError, retryRequired: true } : null },
    };
    // Publish this receipt last. A folder without it is an incomplete, unapproved export.
    await fs.writeFile(receiptPath, JSON.stringify(receipt, null, 2), { flag: 'wx' });
    return { directory, originalPath, acceptedPath, arPath: ar?.path ?? null, arStatus: ar ? 'verified' : arError ? 'failed' : 'not-requested', arError, receiptPath, paths: [originalPath, acceptedSourcePath, acceptedPath, ...(ar ? [ar.reference, ar.path, path.join(directory, 'ar-placement.json')] : []), receiptPath], receipt };
  });
}

module.exports = { exportAccepted };
