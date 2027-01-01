/** AI-agent-compatible local authoring interface. Never modifies the source archive. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import semantic from '../lib/morphivSemantic.js';
import { inspectSource, materializeDocument, prepareAnimationInventory } from '../lib/morphivModel.mjs';
import { readModelFile, readMorphivArchive, writeMorphivArchive } from '../lib/morphivWorkspace.mjs';

const { createDocument, appendOperations, reviseDescription } = semantic;
const [command, input, planPath, destination] = process.argv.slice(2);
const usage = 'Usage: morphiv-agent.mjs inspect ARCHIVE | create REQUEST.json OUTPUT.morphiv | apply ARCHIVE PLAN.json OUTPUT.morphiv';
const readJSON = async file => {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Request must be a JSON file under 1 MB.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
};
const assertRecord = (value, allowed, required) => {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value,key))) throw new Error('Invalid or unknown request fields.');
};
async function applyPlan(document, operations, loadSource) {
  if (!Array.isArray(operations) || operations.length > 100) throw new Error('Provide up to 100 typed operations.');
  const next = await prepareAnimationInventory(document, operations, loadSource);
  return appendOperations(next, operations, next.revision);
}

async function create(requestFile, output) {
  const request = await readJSON(requestFile);
  assertRecord(request, ['name','description','kind','sources','operations'], ['name','description','kind','sources']);
  if (!Array.isArray(request.sources) || !request.sources.length || request.sources.length > 64) throw new Error('Provide between 1 and 64 source GLBs.');
  const sources = [], bytes = new Map();
  let total = 0;
  const base = path.dirname(path.resolve(requestFile));
  for (const source of request.sources) {
    assertRecord(source, ['id','path','name','provenance'], ['id','path','name']);
    const data = await readModelFile(path.resolve(base, source.path));
    if ((total += data.length) > 256 * 1024 * 1024) throw new Error('Combined source data must be under 256 MB.');
    const inspected = await inspectSource(data, { id: source.id, name: source.name, provenance: source.provenance ?? { origin: 'local-agent-import' } });
    sources.push(inspected); bytes.set(source.id, data);
  }
  const initial = createDocument({ id: randomUUID(), name: request.name, description: request.description, kind: request.kind, sources });
  const loadSource = source => bytes.get(source.id);
  const document = await applyPlan(initial, request.operations ?? [], loadSource);
  const preview = await materializeDocument(document, loadSource);
  return writeMorphivArchive(path.resolve(output), document, loadSource, preview);
}

async function edit(archive, file, output) {
  const { document, sources } = await readMorphivArchive(path.resolve(archive));
  const plan = await readJSON(file);
  assertRecord(plan, ['expectedRevision','operations','metadata'], ['expectedRevision','operations']);
  if (plan.expectedRevision !== document.revision) throw new Error('Stale edit plan. Inspect the latest semantic revision first.');
  let edited = plan.metadata ? reviseDescription(document, plan.metadata, document.revision) : document;
  const loadSource = source => sources.get(source.id);
  edited = await applyPlan(edited, plan.operations, loadSource);
  const preview = await materializeDocument(edited, loadSource);
  return writeMorphivArchive(path.resolve(output), edited, loadSource, preview);
}

try {
  if (command === 'inspect' && input && !planPath) {
    const { document, preview, compatibility } = await readMorphivArchive(path.resolve(input), { allowReadOnly: true });
    const inspection = { document, compatibility };
    if (preview) Object.assign(inspection, { bounds: preview.bounds, components: preview.components, materials: preview.materials,
      animations: preview.animations, sourceDeclarations: preview.sourceDeclarations, warnings: preview.warnings });
    console.log(JSON.stringify(inspection, null, 2));
  } else if (command === 'create' && input && planPath && !destination) {
    console.log(JSON.stringify(await create(input, planPath), null, 2));
  } else if (command === 'apply' && input && planPath && destination) {
    console.log(JSON.stringify(await edit(input, planPath, destination), null, 2));
  } else throw new Error(usage);
} catch (error) { console.error(error.message); process.exitCode = 1; }
