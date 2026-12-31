/** Build research archives only after transport and high-resolution visual evidence agree. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createPrototype, restoreRepresentation, prototypeStats } from '../lib/assetPrototype.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const requireEvidence = (value, message) => { if (!value) throw new Error(message); };
const read = async file => { const bytes = await fs.readFile(file); return { json: JSON.parse(bytes), sha256: hash(bytes) }; };
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

function checkReport(report, viewSet) {
  const thresholds = report.options?.thresholds;
  requireEvidence(report.complete && !report.measurementErrors && report.gateVersion === 'edit-aware-fidelity-v2' &&
    report.options.viewSet === viewSet && report.options.resolution === 1024 && thresholds.foregroundMAE === 4 &&
    thresholds.foregroundIoU === 0.97 && thresholds.globalDisagreement === 0.035 && thresholds.localDisagreement === 0.15 &&
    thresholds.controlIoU === 0.90 && thresholds.revealedIoU === 0.90 && thresholds.localColorMAE === 12 &&
    thresholds.localColorIoU === 0.90 && thresholds.minTilePixels === 64 && thresholds.minRevealPixels === 64 &&
    thresholds.sparseCoverageMismatch === 4, 'Incomplete or changed high-resolution visual gate');
}

function visualProof(report, choice) {
  const model = report.models.find(item => item.id === choice.id);
  const profile = model?.profiles.find(item => item.id === 'selected');
  const declared = model?.inputs?.profiles.find(item => item.id === 'selected');
  requireEvidence(model?.rawRepeatPass && model.partitionParityPass && model.plantedMutation?.detected &&
    model.smallControlMutation?.detected && !model.error && profile?.pass && !profile.error &&
    model.inputs.original.sha256 === choice.source.sha256 && model.inputs.reference.sha256 === choice.reference.sha256 &&
    declared?.file.sha256 === choice.selected.fileStats.sha256, `Missing final source-relative visual proof for ${choice.id}`);
  return { model, profile };
}

async function verifiedFile(file, expected) {
  const bytes = await fs.readFile(file);
  requireEvidence(bytes.length === expected.bytes && hash(bytes) === expected.sha256, `File changed: ${file}`);
  return bytes;
}

const [choicesPath, highPath, macroPath, firstReceiptPath, firstTransportPath, fallbackReceiptPath, fallbackTransportPath, output] = process.argv.slice(2);
requireEvidence(output && path.isAbsolute(output), 'Use absolute archive output path and supply all seven evidence files');
const [choices, high, firstReceipt, firstTransport, fallbackReceipt, fallbackTransport] = await Promise.all(
  [choicesPath, highPath, firstReceiptPath, firstTransportPath, fallbackReceiptPath, fallbackTransportPath].map(read));
const macros = await Promise.all(macroPath.split(',').map(read));
checkReport(high.json, 'challenge');
for (const macro of macros) checkReport(macro.json, 'macro');
requireEvidence(Array.isArray(choices.json) && choices.json.length > 0 && choices.json.every(item => /^[a-z0-9][a-z0-9-]*$/.test(item.id)) &&
  new Set(choices.json.map(item => item.id)).size === choices.json.length,
  'Invalid or duplicate archive choices');
await fs.mkdir(output, { recursive: true });
requireEvidence((await fs.readdir(output)).length === 0, 'Archive output must be empty');
const receipt = { highDetailSHA256: high.sha256, macroSHA256: macros.length === 1 ? macros[0].sha256 : null,
  macroReportSHA256s: macros.map(macro => macro.sha256), choicesSHA256: choices.sha256, packages: [] };
for (const choice of choices.json) {
  const { model, profile } = visualProof(high.json, choice);
  const sourceEvidence = [firstReceipt, fallbackReceipt].find(item => item.json.models.some(row => row.id === choice.id &&
    row.status !== 'held' && row.candidate?.sha256 === choice.selected.fileStats.sha256));
  requireEvidence(sourceEvidence, `Missing prior delivery decision for ${choice.id}`);
  const decision = sourceEvidence.json.models.find(item => item.id === choice.id);
  requireEvidence(same(decision.source, choice.source) && same(decision.baseline, choice.baseline) && same(decision.candidate, choice.selected.fileStats),
    `Mismatched delivery record for ${choice.id}`);
  const transportEvidence = sourceEvidence === firstReceipt ? firstTransport : fallbackTransport;
  const transport = transportEvidence.json.models.find(item => item.id === choice.id)?.profiles.find(item => item.profile === choice.selected.profile);
  requireEvidence(transport?.pass && transport.sourceSHA256 === choice.baseline.sha256 && transport.candidateSHA256 === choice.selected.fileStats.sha256,
    `Missing assembled-file transport proof for ${choice.id}`);
  const macro = macros.find(item => item.json.models.some(candidate => candidate.id === choice.id &&
    candidate.inputs?.profiles.some(entry => entry.id === 'selected' && entry.file.sha256 === choice.selected.fileStats.sha256)));
  const requiresMacro = choice.selected.profile === 'webp-quality' || profile.rendered.triangles < model.original.triangles;
  if (requiresMacro || macro) {
    requireEvidence(macro, `Missing macro evidence for ${choice.id}`);
    const proof = visualProof(macro.json, choice);
    requireEvidence(proof.profile.color.some(item => item.view.startsWith('macro-') && item.view !== 'macro-wide' && item.state === 'baseline' &&
      item.referenceForeground >= 0.05 * 1024 * 1024), `Macro view has insufficient source pixels for ${choice.id}`);
  }
  const source = await verifiedFile(model.inputs.original.path, choice.source);
  const reference = await verifiedFile(choice.referenceFile, choice.reference);
  const selected = await verifiedFile(choice.selected.file, choice.selected.fileStats);
  const hold = 'Research source-relative fidelity only; botanical identity, scientific age, native AR quality and universal compatibility remain unverified.';
  const evidence = { quality: '1024px challenge plus sampled edited 512px source fidelity; assembled file transport independently decoded',
    formatProfile: choice.selected.profile, sourceSHA256: choice.source.sha256, transportSourceSHA256: choice.baseline.sha256,
    sourceTriangles: model.original.triangles, deliveryTriangles: profile.rendered.triangles, deliveryDecisionSHA256: sourceEvidence.sha256,
    highDetailSHA256: high.sha256, macroSHA256: macro?.sha256 ?? null,
    transportSHA256: transportEvidence.sha256, controls: model.controls, requiredExtensions: profile.rendered.extensionsRequired,
    compatibilityFallback: 'source', deliveryStatus: 'research-preview' };
  const representations = [
    { id: 'source', state: 'source', role: 'plant', format: 'glb', hold, bytes: source },
    { id: 'reference', state: 'editable-reference', role: 'plant', format: 'glb', hold, bytes: reference },
    { id: 'delivery', state: 'delivery', role: 'plant', format: 'glb', hold, bytes: selected, evidence },
  ];
  const directory = path.join(output, choice.id + '.morphiv');
  const archive = createPrototype(directory, { assetId: choice.id, name: choice.id, representations }, { chunking: 'hybrid-v1' });
  for (const representation of representations) requireEvidence(restoreRepresentation(directory, representation.id).equals(representation.bytes),
    `Archive restore mismatch for ${choice.id}/${representation.id}`);
  receipt.packages.push({ id: choice.id, directory, revision: archive.revision, source: choice.source,
    delivery: choice.selected.fileStats, profile: choice.selected.profile, stats: prototypeStats(directory), hold });
  console.log('EXACT ARCHIVE RESTORE', choice.id);
}
await fs.writeFile(path.join(output, 'archive-receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
