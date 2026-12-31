/** Freeze explicitly selected direct-training-passed profiles for a fresh higher-resolution challenge. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
const [compilePath, trainingPath, output, ...pairs] = process.argv.slice(2);
if (!compilePath || !trainingPath || !output || !pairs.length) throw new Error('Usage: edit-geometry-challenge.mjs COMPILE_RECEIPT TRAINING_REPORT OUTPUT model:profile ...');
const compiled = JSON.parse(await fs.readFile(compilePath, 'utf8'));
const rawReport = await fs.readFile(trainingPath);
const training = JSON.parse(rawReport);
if (training.schemaVersion !== 2 || training.gateVersion !== 'edit-aware-fidelity-v2' || !training.complete || training.error || training.options.viewSet !== 'training') throw new Error('Invalid training report');
const trainingReportSHA256 = createHash('sha256').update(rawReport).digest('hex');
const models = [];
for (const pair of pairs) {
  const [id, profile, extra] = pair.split(':');
  if (!id || !profile || extra || models.some(row=>row.id===id)) throw new Error('Invalid challenge target');
  const original = compiled.models.find(row=>row.id===id);
  const source = training.models.find(row=>row.id===id);
  const candidate = original?.profiles.find(row=>row.id===profile);
  if (!source?.rawRepeatPass || !source.partitionParityPass || !source.plantedMutation?.detected || !source.profiles.find(row=>row.id===profile)?.pass || !candidate?.receipt ||
    source.inputs.original.sha256!==original.source.sha256 || source.inputs.reference.sha256!==original.reference.sha256 || source.inputs.profiles.find(row=>row.id===profile)?.file.sha256!==candidate.sha256) throw new Error('Candidate did not pass individually pinned direct training: '+pair);
  models.push({id,profile,fallback:[],expectedSHA256:candidate.sha256,sourceSHA256:original.source.sha256,referenceSHA256:original.reference.sha256,
    trainingReportSHA256,trainingReportPath:path.resolve(trainingPath),reason:'Previously directly trained profile frozen before fresh high-resolution challenge'});
}
await fs.writeFile(output,JSON.stringify({viewSet:'challenge',resolution:512,status:'frozen-direct-training-choices',trainingReportSHA256,trainingReportPath:path.resolve(trainingPath),models},null,2)+'\n',{flag:'wx'});
