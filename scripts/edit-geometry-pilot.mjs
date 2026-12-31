/** Research-only command-line compiler and selection harness for the edit-aware experiment. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { compileEditGeometry } from '../lib/editGeometry.mjs';
import { optimizeGlb } from '../lib/optimize.mjs';
import { selectRepair } from '../lib/editResponseRepair.mjs';
import { createPrototype, restoreRepresentation, prototypeStats } from '../lib/assetPrototype.js';

const profiles = [
  { id: 'moderate', ratio: 0.55, error: 0.002, lockBorder: false },
  { id: 'strong', ratio: 0.25, error: 0.006, lockBorder: false },
  { id: 'aggressive-full-texture', ratio: 0.08, error: 0.015, lockBorder: false },
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fileStats = bytes => ({ bytes: bytes.length, sha256: digest(bytes),
  wireBytes: Math.min(bytes.length, gzipSync(bytes, { level: 6 }).length) });
const equalList = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const ensureReport = (report, viewSet) => {
  if (report.schemaVersion !== 2 || report.gateVersion !== 'edit-aware-fidelity-v2' || report.complete !== true || report.error || typeof report.measurementErrors !== 'boolean' || report.options?.viewSet !== viewSet) throw new Error('Incomplete or wrong-phase version-2 render report');
  const {thresholds,resolution} = report.options;
  if (resolution !== (viewSet==='challenge'?512:256) || thresholds.foregroundMAE !== 4 || thresholds.foregroundIoU !== 0.97 || thresholds.globalDisagreement !== 0.035 || thresholds.localDisagreement !== 0.15 || thresholds.minTilePixels !== 64 || thresholds.controlIoU !== .90 || thresholds.revealedIoU !== .90 || thresholds.minRevealPixels !== 64 || thresholds.localColorMAE !== 12 || thresholds.localColorIoU !== .90 || thresholds.sparseCoverageMismatch !== 4) throw new Error('Unexpected benchmark gates');
};
const safeId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(id);
async function readJson(filename) { return JSON.parse(await fs.readFile(filename, 'utf8')); }
async function writeJson(filename, data) { await fs.writeFile(filename, JSON.stringify(data, null, 2) + '\n'); }
async function createOutput(target) { await fs.mkdir(target, { recursive: true });
  if ((await fs.readdir(target)).length) throw new Error('Output directory must be empty'); }

async function prepare(inputPath, target) {
  const input = await readJson(inputPath);
  if (!Array.isArray(input.models) || !input.models.length) throw new Error('Missing input models');
  await createOutput(target);
  const manifest = { models: [], resolution: 256, visibilityThreshold: 0.035,
    localVisibilityThreshold: 0.15, colorThreshold: 4, iouThreshold: 0.97, viewSet: 'training' };
  const ledger = { inputPath: path.resolve(inputPath), profiles, models: [], status: 'research-only' };
  for (const item of input.models) {
    if (!safeId(item.id) || ledger.models.some(model => model.id === item.id)) throw new Error('Invalid or duplicate model ID');
    const source = await fs.readFile(path.resolve(path.dirname(inputPath), item.path));
    if (digest(source) !== item.sourceSHA256) throw new Error('Input SHA mismatch: ' + item.id);
    const folder = path.join(target, item.id);
    await fs.mkdir(folder);
    const original = path.join(folder, 'original.glb');
    await fs.writeFile(original, source);
    const maxControls = item.maxControls ?? 6;
    const compiled = await compileEditGeometry(source, { profiles, maxControls });
    const reference = path.join(folder, 'reference.glb');
    await fs.writeFile(reference, compiled.referenceBytes);
    const record = { id: item.id, role: item.role, source: fileStats(source), reference: fileStats(compiled.referenceBytes),
      compiler: compiled.receipt, profiles: [] };
    ledger.models.push(record);
    const entry = { id: item.id, original, reference, maxControls, controls: compiled.receipt.controls.map(control => control.id), profiles: [] };
    for (const candidate of compiled.candidates) {
      const file = path.join(folder, candidate.id + '.glb');
      await fs.writeFile(file, candidate.bytes);
      record.profiles.push({ id: candidate.id, ...fileStats(candidate.bytes), receipt: candidate.receipt });
      entry.profiles.push({ id: candidate.id, file });
    }
    // Use exactly the existing detail pipeline on the reference to retain edit targets.
    // The production aggressive pipeline can flatten the source. Its unedited appearance
    // remains a useful comparison, but it is not an editable representation.
    if (entry.controls.length && item.role !== 'protected-control') {
      for (const [id, bytes, opts, uneditedOnly] of [
        ['existing-detail', compiled.referenceBytes, { detailPreserving: true }, false],
        ['existing-aggressive', source, {}, true],
      ]) {
        const result = await optimizeGlb(bytes, opts);
        const file = path.join(folder, id + '.glb');
        await fs.writeFile(file, result.bytes);
        record.profiles.push({ id, ...fileStats(result.bytes), before: result.before, after: result.after });
        entry.profiles.push({ id, file, ...(uneditedOnly ? { uneditedOnly: true } : {}) });
      }
      manifest.models.push(entry);
    } else {
      record.status = item.role === 'protected-control' ? 'animated-protection-receipt-only' : 'protected-or-unsupported-no-editable-controls';
    }
    await writeJson(path.join(target, 'compile-receipt.json'), ledger);
    await writeJson(path.join(target, 'render-manifest.json'), manifest);
    console.log('COMPILED', item.id, 'controls', entry.controls.length, 'profiles', entry.profiles.length);
  }
  console.log('PREPARED', ledger.models.length, 'models;', manifest.models.length, 'editable visual cases');
}

// A repair plan references exact source-local control IDs. The plan is evidence-derived,
// and never mutates the source or promotes a derivative. A new visual run must certify it.
async function repair(inputPath, planPath, target) {
  const sourceManifest = await readJson(inputPath);
  const plan = await readJson(planPath);
  await createOutput(target);
  const manifest = { ...sourceManifest, models: [], resolution:plan.resolution ?? sourceManifest.resolution, viewSet: plan.viewSet ?? 'heldout' };
  if (!['training', 'heldout', 'confirmation', 'challenge'].includes(manifest.viewSet)) throw new Error('Invalid repair view set');
  if (!Array.isArray(plan.models) || !plan.models.length) throw new Error('No eligible repair decisions');
  const ledger = { status: 'research-only-awaiting-independent-render', planPath:path.resolve(planPath), planSHA256:digest(await fs.readFile(planPath)), models: [] };
  for (const entry of sourceManifest.models) {
    const decision = plan.models.find(row => row.id === entry.id);
    if (!decision) { console.log('HELD no repair decision', entry.id); continue; }
    if (['confirmation','challenge'].includes(manifest.viewSet) && ![decision.expectedSHA256,decision.sourceSHA256,decision.referenceSHA256,decision.trainingReportSHA256].every(hash=>typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash))) throw new Error('Missing frozen confirmation evidence');
    const profile = profiles.find(row => row.id === decision.profile);
    if (!profile) throw new Error('Unknown profile: ' + decision.profile);
    const fallback = [...new Set(decision.fallback || [])];
    if (fallback.some(id => !entry.controls.includes(id))) throw new Error('Unknown repair control ID');
    const inputBytes = await fs.readFile(entry.original);
    const overrides = decision.overrides ?? {};
    if (Object.keys(overrides).some(id => !entry.controls.includes(id))) throw new Error('Unknown override control ID');
    const result = await compileEditGeometry(inputBytes, { profiles: [profile], maxControls: entry.maxControls ?? 6,
      fallbackByProfile: { [profile.id]: fallback }, overridesByProfile: { [profile.id]: overrides } });
    if (JSON.stringify(result.receipt.controls.map(control => control.id)) !== JSON.stringify(entry.controls)) throw new Error('Control identity changed: ' + entry.id);
    const candidate = result.candidates[0];
    if (decision.expectedSHA256 && digest(candidate.bytes) !== decision.expectedSHA256) throw new Error('Frozen trained candidate bytes changed');
    if (decision.sourceSHA256 && digest(inputBytes) !== decision.sourceSHA256) throw new Error('Frozen source bytes changed');
    if (decision.referenceSHA256 && result.receipt.referenceSHA256 !== decision.referenceSHA256) throw new Error('Frozen reference bytes changed');
    const folder = path.join(target, entry.id);
    await fs.mkdir(folder);
    const file = path.join(folder, 'adaptive.glb');
    await fs.writeFile(file, candidate.bytes);
    ledger.models.push({ id: entry.id, source: fileStats(inputBytes), file, fallback, profile: profile.id,
      reason: decision.reason, overrides, planSHA256: digest(await fs.readFile(planPath)), trainingReportSHA256: decision.trainingReportSHA256 ?? plan.trainingReportSHA256 ?? null, trainingReportPath:decision.trainingReportPath ?? plan.trainingReportPath ?? null, ...fileStats(candidate.bytes), receipt: candidate.receipt });
    manifest.models.push({ ...entry, profiles: [{ id: 'adaptive', file }] });
    await writeJson(path.join(target, 'repair-receipt.json'), ledger);
    await writeJson(path.join(target, 'render-manifest.json'), manifest);
    console.log('REPAIRED', entry.id, profile.id, 'original controls', fallback.length);
  }
}
async function select(compilePath, renderPath, target) {
  const compiled = await readJson(compilePath);
  const rendered = await readJson(renderPath);
  ensureReport(rendered, 'training');
  const plan = { trainingReportPath:path.resolve(renderPath), compileReceiptSHA256:digest(await fs.readFile(compilePath)), status: 'predicted-binary-visibility-repair-requires-direct-training-color', viewSet:'training', trainingReportSHA256: digest(await fs.readFile(renderPath)), models: [] };
  const resolution = rendered.options.resolution;
  const readMask = async row => {
    const bytes = await fs.readFile(path.resolve(path.dirname(renderPath), row.file));
    if (digest(bytes) !== row.sha256) throw new Error('Mask SHA mismatch');
    if (bytes.length !== resolution * resolution * 2) throw new Error('Mask dimensions do not match');
    return Array.from({ length: resolution * resolution }, (_, i) => bytes.readUInt16LE(i * 2));
  };
  for (const model of rendered.models) {
    const source = compiled.models.find(row => row.id === model.id);
    if (!source) throw new Error('Missing source metadata: ' + model.id);
    const controls = source.compiler.controls.map(row => row.id);
    if (!model.rawRepeatPass || !model.partitionParityPass || model.error || !model.plantedMutation?.detected || !equalList(controls,model.controls)) {
      console.log('HELD PARTITION', model.id); continue;
    }
    if (model.inputs.original.sha256 !== source.source.sha256 || model.inputs.reference.sha256 !== source.reference.sha256) throw new Error('Training source receipt mismatch');
    const variants = [];
    for (const profile of model.profiles.filter(row => profiles.some(config => config.id === row.id))) {
      if (profile.error || !profile.maskFiles?.length) continue;
      const compiledProfile = source.profiles.find(row => row.id === profile.id);
      const receipt = compiledProfile.receipt;
      if (model.inputs.profiles.find(row => row.id === profile.id)?.file.sha256 !== compiledProfile.sha256 || receipt.candidateSHA256 !== compiledProfile.sha256) throw new Error('Training profile receipt mismatch');
      const referenceTriangles = controls.map(id => receipt.controls.find(row => row.id === id).referenceTriangles);
      const proxyTriangles = controls.map(id => receipt.controls.find(row => row.id === id).candidateTriangles);
      const views = [];
      let permanentChanged = false;
      const permanentBit = 1 << controls.length;
      for (const entry of model.referenceMaskFiles) {
        const candidate = profile.maskFiles.find(row => row.view === entry.view);
        if (!candidate) throw new Error('Missing candidate mask view');
        const rawFull = await readMask(entry);
        const proxyFull = await readMask(candidate);
        // Permanent geometry is neither edited nor repaired by this compiler. Any disagreement prevents a valid prediction.
        if (rawFull.some((mask, index) => (mask & permanentBit) !== (proxyFull[index] & permanentBit))) { permanentChanged = true; break; }
        if (rawFull.some(mask => mask >= permanentBit * 2) || proxyFull.some(mask => mask >= permanentBit * 2)) throw new Error('Unrecognized mask bit');
        views.push({ width: resolution, height: resolution, raw: rawFull.map(mask => mask & (permanentBit - 1)),
          proxy: proxyFull.map(mask => mask & (permanentBit - 1)), permanent: rawFull.map(mask => Number(Boolean(mask & permanentBit))) });
      }
      if (permanentChanged) { console.log('HELD permanent coverage mismatch',model.id,profile.id); continue; }
      if (views.length !== 3) throw new Error('Wrong training view count');
      const predictions = selectRepair({ views, controls: controls.length, referenceTriangles, proxyTriangles });
      const restOnly = predictions.choices.filter(row => row.restFeasible).sort((a,b) => a.triangles - b.triangles || a.mask - b.mask)[0];
      variants.push({ profile: profile.id, sourceSHA256:source.source.sha256, referenceSHA256:source.reference.sha256, candidateSHA256:compiledProfile.sha256, predicted: predictions.selected, restOnly,
        candidateColorPass: profile.colorPass, candidateVisibilityPass: profile.visibilityPass,
        sourceControls: referenceTriangles.reduce((a,b) => a+b,0), proxyControls: proxyTriangles.reduce((a,b) => a+b,0) });
    }
    if (!variants.length) { console.log('HELD NO VALID MASKS', model.id); continue; }
    variants.sort((a,b) => a.predicted.triangles - b.predicted.triangles || Number(b.candidateColorPass) - Number(a.candidateColorPass) || a.predicted.globalWorst - b.predicted.globalWorst);
    const selected = variants[0];
    const restOnly = [...variants].sort((a,b) => a.restOnly.triangles-b.restOnly.triangles)[0];
    const fallback = controls.filter((_, bit) => selected.predicted.mask & (1 << bit));
    plan.models.push({ id:model.id, profile:selected.profile, sourceSHA256:source.source.sha256, referenceSHA256:source.reference.sha256, controls, fallback, reason:'Minimum predicted retained triangles passing all sampled hide and reveal combinations, global and localized gates',
      selected, restOnly: { profile:restOnly.profile, choice:restOnly.restOnly }, variants });
    console.log('SELECTED', model.id, selected.profile, selected.predicted.triangles, 'original controls', fallback.length);
  }
  await writeJson(target, plan);
}
async function archive(manifestPath, receiptPath, reportPath, target) {
  const manifest = await readJson(manifestPath);
  const receipts = await readJson(receiptPath);
  const frozenBytes = await fs.readFile(receipts.planPath);
  if (digest(frozenBytes) !== receipts.planSHA256) throw new Error('Frozen plan SHA mismatch');
  const frozen = JSON.parse(frozenBytes);
  const report = await readJson(reportPath);
  ensureReport(report, manifest.viewSet);
  if (frozen.viewSet !== manifest.viewSet) throw new Error('Frozen view-set mismatch');
  if (!['heldout', 'confirmation', 'challenge'].includes(manifest.viewSet)) throw new Error('Archive requires independent camera manifest');
  await createOutput(target);
  const packages = [];
  for (const entry of manifest.models) {
    const receipt = receipts.models.find(row => row.id === entry.id);
    const outcome = report.models.find(row => row.id === entry.id);
    const profile = outcome?.profiles?.find(row => row.id === 'adaptive');
    if (!receipt || !profile || !outcome.rawRepeatPass || !outcome.partitionParityPass || !outcome.plantedMutation?.detected || !profile.pass || outcome.error || profile.error) {
      console.log('HELD ARCHIVE', entry.id); continue;
    }
    const sourceTriangles = receipt.receipt.controls.reduce((sum,c) => sum + c.referenceTriangles,0) + receipt.receipt.protectedOccurrences.reduce((sum,c) => sum + c.triangles,0);
    const saved = sourceTriangles - receipt.receipt.stats.occurrenceTriangles;
    if (saved < 100 || saved / sourceTriangles < .01) { console.log('HELD ARCHIVE NO MEANINGFUL TRIANGLE SAVING',entry.id); continue; }
    const decision = frozen.models.find(row=>row.id===entry.id);
    if (!decision || decision.expectedSHA256 !== receipt.sha256 || decision.trainingReportSHA256 !== receipt.trainingReportSHA256 || decision.trainingReportPath !== receipt.trainingReportPath || receipt.planSHA256 !== receipts.planSHA256 || !equalList(decision.fallback,receipt.fallback)) throw new Error('Frozen plan receipt mismatch');
    const trainedBytes = await fs.readFile(receipt.trainingReportPath);
    if (digest(trainedBytes) !== receipt.trainingReportSHA256) throw new Error('Frozen training report SHA mismatch');
    const trained = JSON.parse(trainedBytes);
    ensureReport(trained,'training');
    const trainingModel = trained.models.find(row=>row.id===entry.id);
    if (!trainingModel?.rawRepeatPass || !trainingModel.partitionParityPass || !trainingModel.plantedMutation?.detected || trainingModel.inputs.original.sha256!==receipt.source.sha256 || trainingModel.inputs.reference.sha256!==receipt.receipt.referenceSHA256 || !equalList(trainingModel.controls,entry.controls) || !equalList(receipt.receipt.controls.map(c=>c.id),entry.controls) || !trainingModel.profiles.some(row=>row.pass && trainingModel.inputs.profiles.find(x=>x.id===row.id)?.file.sha256===receipt.sha256)) throw new Error('Frozen candidate lacks passing training evidence');
    const original = await fs.readFile(entry.original);
    const reference = await fs.readFile(entry.reference);
    const candidate = await fs.readFile(entry.profiles[0].file);
    if (!equalList(outcome.controls, entry.controls) || digest(original) !== outcome.inputs.original.sha256 || digest(reference) !== outcome.inputs.reference.sha256 || digest(candidate) !== outcome.inputs.profiles.find(row => row.id === 'adaptive')?.file.sha256 ||
      digest(original) !== receipt.source.sha256 || digest(candidate) !== receipt.sha256 || digest(reference) !== receipt.receipt.referenceSHA256) throw new Error('Archive source receipt mismatch');
    const hold = 'Research geometry derivative only; botanical identity, age, realism, continuous edits and physical-device review remain unverified.';
    const evidence = { sourceSHA256: receipt.source.sha256, trainingRepair: receipt.fallback,
      quality: `Sampled ${report.options.resolution}px static hide/reveal visibility and edited lit color gates passed at three independent ${report.options.viewSet} camera views`, controls: entry.controls,
      trainingReportSHA256:receipt.trainingReportSHA256, planSHA256:receipt.planSHA256, validationReportSHA256: digest(await fs.readFile(reportPath)), globalReportHadMeasurementErrors:report.measurementErrors, status: 'research-only' };
    const representations = [
      { id:'source', state:'source', role:'plant', format:'glb', hold, bytes:original },
      { id:'reference', state:'partitioned-reference', role:'plant', format:'glb', hold, bytes:reference },
      { id:'adaptive', state:receipt.fallback.length?'sampled-edit-aware-repair':'sampled-static-geometry', role:'plant', format:'glb', hold, bytes:candidate, evidence },
    ];
    const destination = path.join(target, entry.id + '.morphiv');
    const result = createPrototype(destination,{ assetId:entry.id, name:entry.id, representations },{ chunking:'hybrid-v1' });
    for (const rep of representations) if (!restoreRepresentation(destination,rep.id).equals(rep.bytes)) throw new Error('Archive exact restore mismatch');
    packages.push({ id:entry.id, revision:result.revision, stats:prototypeStats(destination), status:'research-only' });
  }
  await writeJson(path.join(target,'archive-receipt.json'), { packages, status:'research-only' });
}
// Freeze a final plan from direct training renders. The predicted mixed candidate
// competes with every unmodified profile that passed the same full training gate.
// Only after this selection is the fresh confirmation camera set opened.
async function choose(predictedPath, adaptiveReceiptPath, adaptiveTrainingPath, target) {
  const predicted = await readJson(predictedPath);
  const repaired = await readJson(adaptiveReceiptPath);
  const report = await readJson(adaptiveTrainingPath);
  ensureReport(report, 'training');
  const final = { viewSet:'confirmation', status:'direct-training-passed-awaiting-confirmation',
    trainingReportPath:path.resolve(adaptiveTrainingPath), trainingReportSHA256:digest(await fs.readFile(adaptiveTrainingPath)), predictedPlanSHA256:digest(await fs.readFile(predictedPath)), models:[] };
  for (const row of predicted.models) {
    const receipt = repaired.models.find(model => model.id === row.id);
    const outcome = report.models.find(model => model.id === row.id);
    if (outcome && !equalList(outcome.controls,row.controls)) throw new Error('Adaptive training control mismatch');
    const candidate = outcome?.profiles?.find(profile => profile.id === 'adaptive');
    if (receipt && (receipt.planSHA256 !== digest(await fs.readFile(predictedPath)) || receipt.trainingReportSHA256 !== predicted.trainingReportSHA256 || receipt.profile !== row.profile || !equalList(receipt.fallback,row.fallback) || !equalList(receipt.receipt.controls.map(c=>c.id),row.controls))) throw new Error('Adaptive training plan mismatch');
    const choices = row.variants.filter(variant => variant.candidateColorPass && variant.candidateVisibilityPass)
      .map(variant => ({ profile:variant.profile, fallback:[], triangles:variant.proxyControls, expectedSHA256:variant.candidateSHA256, sourceSHA256:variant.sourceSHA256, referenceSHA256:variant.referenceSHA256, trainingReportSHA256:predicted.trainingReportSHA256, trainingReportPath:predicted.trainingReportPath, reason:'Direct full-color and visibility training profile passed' }));
    if (receipt && outcome?.rawRepeatPass && outcome.partitionParityPass && outcome.plantedMutation?.detected && candidate?.pass &&
      outcome.inputs.original.sha256 === receipt.source.sha256 && outcome.inputs.reference.sha256 === receipt.receipt.referenceSHA256 &&
      outcome.inputs.profiles.find(profile=>profile.id==='adaptive')?.file.sha256 === receipt.sha256) {
      choices.push({profile:row.profile,fallback:row.fallback,overrides:receipt.overrides,expectedSHA256:receipt.sha256,sourceSHA256:receipt.source.sha256,referenceSHA256:receipt.receipt.referenceSHA256,trainingReportSHA256:final.trainingReportSHA256,trainingReportPath:final.trainingReportPath,triangles:receipt.receipt.controls.reduce((sum,c)=>sum+c.candidateTriangles,0),
        reason:'Paired repair selected by all edit combinations, direct full-color training passed'});
    }
    choices.sort((a,b)=>a.triangles-b.triangles || b.fallback.length-a.fallback.length);
    const selected = choices[0];
    if (!selected) { console.log('HELD no full-color training pass',row.id); continue; }
    if (selected.triangles >= row.selected.sourceControls) { console.log('HELD no triangle reduction',row.id); continue; }
    final.models.push({id:row.id,...selected});
    console.log('FROZEN',row.id,selected.profile,selected.triangles,'fallback',selected.fallback.length);
  }
  await writeJson(target,final);
}
const [action, ...args] = process.argv.slice(2);
if (action === 'choose' && args.length === 4) await choose(...args.map(item => path.resolve(item)));
else if (action === 'archive' && args.length === 4) await archive(...args.map(item => path.resolve(item)));
else if (action === 'select' && args.length === 3) await select(path.resolve(args[0]), path.resolve(args[1]), path.resolve(args[2]));
else if (action === 'prepare' && args.length === 2) await prepare(path.resolve(args[0]), path.resolve(args[1]));
else if (action === 'repair' && args.length === 3) await repair(path.resolve(args[0]), path.resolve(args[1]), path.resolve(args[2]));
else throw new Error('Usage: edit-geometry-pilot.mjs prepare INPUTS.json NEW_OUTPUT | select COMPILE_RECEIPT.json RENDER_REPORT.json PLAN.json | repair RENDER_MANIFEST.json PLAN.json NEW_OUTPUT | archive MANIFEST.json REPAIR_RECEIPT.json REPORT.json NEW_OUTPUT');
