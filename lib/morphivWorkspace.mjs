/** Local, immutable semantic masters. Rendering/exports are derived from the typed document. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import semantic from './morphivSemantic.js';
import { currentMaterializerIdentity, inspectSource, inspectSourceAndBounds, materializeDocument, prepareAnimationInventory } from './morphivModel.mjs';
import dimensions from './generationDimensions.js';
import prototype from './assetPrototype.js';
import prototypeWorker from './growthAssetPrototype.js';

const { createDocument, validateDocument, appendOperation, appendOperations, addSource, reviseDescription, forkDocument, encodeDocument, decodeDocument, activeSourceIds } = semantic;
const { openPrototypeSnapshot } = prototype;
const { buildOffMainThread } = prototypeWorker;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_JSON = 32 * 1024 * 1024;
const MAX_ARCHIVE_RESTORE_BYTES = 2 * MAX_BYTES + MAX_JSON;
const MAX_HISTORY = 2048;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const requireId = value => {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error('Invalid Morphiv project identifier.');
  return value;
};
const requireHash = value => {
  if (typeof value !== 'string' || !HASH.test(value)) throw new Error('Invalid Morphiv revision or asset hash.');
  return value;
};

async function regularRead(file, limit) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error('Invalid or oversized Morphiv file.');
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size || bytes.length > limit) throw new Error('Morphiv file changed during reading.');
    return bytes;
  } finally { await handle.close(); }
}

/** Dialog-selected files only; a project never resolves source file paths supplied by renderer data. */
export async function readModelFile(file) {
  if (path.extname(file).toLowerCase() !== '.glb') throw new Error('Choose a self-contained GLB model.');
  return regularRead(file, MAX_BYTES);
}

async function managedDirectory(parent, name) {
  const directory = path.join(parent, name);
  const entry = await fs.lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink() || await fs.realpath(directory) !== directory) throw new Error('Invalid Morphiv storage directory.');
  return directory;
}

async function immutableWrite(file, bytes) {
  try { await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST' || !(await regularRead(file, MAX_BYTES)).equals(bytes)) throw error;
  }
}

async function publishHead(directory, head) {
  const buffer = Buffer.from(JSON.stringify(head) + '\n');
  const temporary = path.join(directory, `head-${randomUUID()}.tmp`);
  await fs.writeFile(temporary, buffer, { flag: 'wx', mode: 0o600 });
  await fs.rename(temporary, path.join(directory, 'head.json'));
}

function verifyHead(head, id) {
  if (!head || head.schema !== 1 || head.id !== id || !Array.isArray(head.history) || head.history.length < 1 ||
      head.history.length > MAX_HISTORY || !Number.isInteger(head.cursor) || head.cursor < 0 || head.cursor >= head.history.length) {
    throw new Error('Invalid Morphiv project history.');
  }
  head.history.forEach(requireHash);
  return head;
}

const HOLD = { status: 'unreviewed', reason: 'Editable master; botanical identity, source realism, growth evidence and physical-device quality require independent review.' };

function verifyMaterializerIdentity(value) {
  if (value === undefined) return null; // Earlier semantic v1 archives predate the identity.
  const record = object => object !== null && typeof object === 'object' && !Array.isArray(object);
  const label = text => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[\u0000-\u001f\u007f]/.test(text);
  const validKeys = (object, keys) => record(object) && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
  if (!validKeys(value, ['schema','engine','generator','libraries','runtime']) || value.schema !== 'morphiv-materializer-identity-v1' ||
      !label(value.engine) || !label(value.generator) || !record(value.libraries) || Object.keys(value.libraries).length < 1 ||
      Object.keys(value.libraries).length > 32 || !Object.entries(value.libraries).every(([name, version]) => label(name) && label(version)) ||
      !validKeys(value.runtime, ['node','v8','electron','platform','arch']) ||
      !['node','v8','platform','arch'].every(key => label(value.runtime[key])) || !(value.runtime.electron === null || label(value.runtime.electron))) {
    throw new Error('Invalid archive materializer identity.');
  }
  return value;
}

export async function writeMorphivArchive(directory, document, sourceBytes, preview) {
  validateDocument(document);
  if (!document.sources.length || !preview.bytes) throw new Error('Add model geometry before saving a Morphiv archive.');
  if (document.sources.length > 510 || preview.bytes.length > MAX_BYTES) throw new Error('Model exceeds Morphiv archive authoring limits.');
  const materializer = currentMaterializerIdentity();
  if (preview.semanticRevision !== document.revision || !isDeepStrictEqual(preview.materializer, materializer)) {
    throw new Error('Materialize the current semantic revision with this Creator before saving a Morphiv archive.');
  }
  const representations = [{ id: 'semantic', state: 'semantic-master', role: 'machine-readable object', format: 'json', bytes: encodeDocument(document), hold: HOLD,
    evidence: { schema: document.schema, revision: document.revision } }];
  let totalSourceBytes = 0;
  for (const source of document.sources) {
    const bytes = Buffer.from(await sourceBytes(source));
    if (hash(bytes) !== source.sha256 || (totalSourceBytes += bytes.length) > MAX_BYTES) throw new Error('Source hash mismatch or total size limit exceeded while saving Morphiv.');
    representations.push({ id: `source-${source.id}`, state: 'source', role: 'immutable source', format: 'glb', bytes, hold: HOLD,
      evidence: { sourceId: source.id, sourceSha256: source.sha256, provenance: source.provenance } });
  }
  representations.push({ id: 'master', state: 'editable-master', role: 'materialized glTF', format: 'glb', bytes: Buffer.from(preview.bytes), hold: HOLD,
    evidence: { semanticRevision: document.revision, sourceIds: activeSourceIds(document), archivedSourceIds: document.sources.map(source => source.id), units: document.units, materializer } });
  const parent = await fs.realpath(path.dirname(path.resolve(directory)));
  const destination = path.join(parent, path.basename(directory));
  const requireVacant = async () => {
    try { await fs.lstat(destination); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    throw new Error('Morphiv archive destination already exists.');
  };
  await requireVacant();
  // Publish only after the worker has restored and verified every representation.
  // A failed or interrupted save can never appear as a finished archive.
  const staging = await fs.mkdtemp(path.join(parent, '.morphiv-partial-'));
  try {
    const receipt = await buildOffMainThread(staging, { assetId: document.id, name: document.name, representations });
    await requireVacant();
    await fs.rename(staging, destination);
    return { path: destination, semanticRevision: document.revision, archiveRevision: receipt.revision, ...receipt };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }); // This invocation's own mkdtemp directory only.
    throw error;
  }
}

async function readArchivePayloads(snapshot) {
  const { manifest } = snapshot;
  if (manifest.assemblies !== undefined || manifest.representations.some(rep => rep.dependencies.length > 0)) {
    throw new Error('Archive contains unsupported semantic assembly or dependency metadata.');
  }
  const semanticRep = snapshot.representation('semantic');
  const master = snapshot.representation('master');
  if (semanticRep?.format !== 'json' || master?.format !== 'glb' || semanticRep.rawBytes > MAX_JSON || master.rawBytes > MAX_BYTES) throw new Error('This archive has no supported semantic master.');
  const semanticBytes = snapshot.restore('semantic');
  const document = decodeDocument(semanticBytes);
  if (!semanticBytes.equals(encodeDocument(document))) throw new Error('Archive semantic document bytes are not canonical.');
  if (manifest.assetId !== document.id || manifest.name !== document.name ||
      document.sources.length < 1 || document.sources.length > 510 ||
      semanticRep.state !== 'semantic-master' || semanticRep.evidence.schema !== document.schema ||
      semanticRep.evidence.revision !== document.revision || master.state !== 'editable-master' ||
      master.evidence.semanticRevision !== document.revision || master.evidence.units !== document.units) {
    throw new Error('Archive semantic binding mismatch.');
  }
  if (!isDeepStrictEqual(master.evidence.sourceIds, activeSourceIds(document)) ||
      (master.evidence.archivedSourceIds !== undefined &&
        !isDeepStrictEqual(master.evidence.archivedSourceIds, document.sources.map(source => source.id)))) {
    throw new Error('Archive master source binding mismatch.');
  }
  if (manifest.representations.length !== document.sources.length + 2) throw new Error('Archive contains unexpected or missing master representations.');
  const declaredMaterializer = verifyMaterializerIdentity(master.evidence.materializer);
  const sources = new Map();
  let total = 0;
  for (const source of document.sources) {
    const rep = snapshot.representation(`source-${source.id}`);
    if (rep?.format !== 'glb' || rep.state !== 'source' || rep.rawBytes > MAX_BYTES || (total += rep.rawBytes) > MAX_BYTES ||
        rep.sha256 !== source.sha256 || rep.evidence.sourceId !== source.id ||
        rep.evidence.sourceSha256 !== source.sha256 || !isDeepStrictEqual(rep.evidence.provenance, source.provenance)) {
      throw new Error('Archive source binding mismatch or size limit exceeded.');
    }
    const bytes = snapshot.restore(rep.id);
    // Validate the declared stable component/material bindings, not only the source bytes.
    const inspected = await inspectSource(bytes, { id: source.id, name: source.name, provenance: source.provenance });
    if (!isDeepStrictEqual(inspected.components, source.components) || !isDeepStrictEqual(inspected.materials, source.materials)) throw new Error('Archive component inventory differs from source.');
    if (Object.hasOwn(source, 'animations') && !isDeepStrictEqual(inspected.animations, source.animations)) throw new Error('Archive animation inventory differs from source.');
    sources.set(source.id, bytes);
  }
  const archived = snapshot.restore('master');
  return { document, sources, archived, master, declaredMaterializer };
}

export async function readMorphivArchive(directory, { allowReadOnly = false } = {}) {
  // Each representation is restored once, including a 32 MiB semantic JSON,
  // up to 256 MiB of sources in total, and a separate 256 MiB master. Cache
  // work is released before semantic replay allocates geometry.
  const snapshot = openPrototypeSnapshot(directory, { maxRestoredBytes: MAX_ARCHIVE_RESTORE_BYTES, maxDecodedBytes: MAX_ARCHIVE_RESTORE_BYTES });
  const { document, sources, archived, master, declaredMaterializer } = await readArchivePayloads(snapshot).finally(() => snapshot.close());
  // The package reader has already validated the GLB layout and exact bytes.
  const masterJson = JSON.parse(archived.subarray(20, 20 + archived.readUInt32LE(12)).toString('utf8'));
  const generator = masterJson.asset.generator ?? null;
  if (generator !== null && typeof generator !== 'string') throw new Error('Invalid archive materializer generator.');
  if (declaredMaterializer && generator !== declaredMaterializer.generator) throw new Error('Archive materializer generator binding mismatch.');
  const current = currentMaterializerIdentity();
  const compatibility = { declaredMaterializer, currentMaterializer: current,
    archivedMaster: { sha256: master.sha256, bytes: archived.length, generator } };

  function readOnly(reason, error) {
    // This mode is explicit and reserved for non-editing inspection. The
    // archived GLB is content-addressed, but an unverified replay cannot be
    // used as an editable preview. A mismatch in the exact declared runtime
    // remains a hard error, even when read-only inspection was requested.
    if (isDeepStrictEqual(declaredMaterializer, current)) {
      throw new Error('Archived master replay does not match its declared Creator materializer.', { cause: error });
    }
    if (!allowReadOnly) {
      throw new Error('Archived master replay could not be verified with this Creator. Inspect the archive read-only or use a compatible Creator version.', { cause: error });
    }
    return { document, sources, preview: null, archivedMaster: archived,
      compatibility: { ...compatibility, status: 'read-only', replayVerified: false, reason } };
  }

  if (declaredMaterializer && (declaredMaterializer.engine !== current.engine || declaredMaterializer.generator !== current.generator)) {
    return readOnly('unsupported-materializer');
  }
  let preview;
  try { preview = await materializeDocument(document, source => sources.get(source.id)); }
  catch (error) { return readOnly('replay-failed', error); }
  if (!preview.bytes || !Buffer.from(preview.bytes).equals(archived)) return readOnly('replay-mismatch');
  return { document, sources, preview, compatibility: { ...compatibility, status: 'verified-replay', replayVerified: true } };
}

export class MorphivWorkspace {
  constructor(root) { this.root = path.resolve(root); this.queue = Promise.resolve(); }

  enqueue(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  async rootDirectory() {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    return fs.realpath(this.root);
  }

  async directory(id) { return managedDirectory(await this.rootDirectory(), requireId(id)); }

  async load(id) {
    const directory = await this.directory(id);
    const head = verifyHead(JSON.parse(await regularRead(path.join(directory, 'head.json'), MAX_JSON)), id);
    const revisions = await managedDirectory(directory, 'revisions');
    const document = decodeDocument(await regularRead(path.join(revisions, `${requireHash(head.history[head.cursor])}.json`), MAX_JSON));
    if (document.id !== id || document.revision !== head.history[head.cursor]) throw new Error('Morphiv history revision mismatch.');
    return { directory, revisions, head, document };
  }

  async sourceReader(directory, document) {
    const sourceDirectory = await managedDirectory(directory, 'sources');
    let total = 0;
    const sources = new Map();
    for (const source of document.sources) {
      const bytes = await regularRead(path.join(sourceDirectory, `${requireHash(source.sha256)}.glb`), MAX_BYTES);
      if (hash(bytes) !== source.sha256 || (total += bytes.length) > MAX_BYTES) throw new Error('Invalid Morphiv source hash or total geometry size.');
      sources.set(source.id, bytes);
    }
    return source => {
      const bytes = sources.get(source.id);
      if (!bytes) throw new Error('Missing Morphiv source.');
      return bytes;
    };
  }

  async build(directory, document) {
    if (!document.sources.length) return { bytes: null, bounds: null, components: [], materials: [], animations: [], warnings: [] };
    if (document.sources.length > 510) throw new Error('A Morphiv master supports up to 510 source objects.');
    const preview = await materializeDocument(document, await this.sourceReader(directory, document));
    if (preview.bytes && (!preview.bytes.length || preview.bytes.length > MAX_BYTES)) throw new Error('Materialized master exceeds the 256 MB editor limit.');
    return preview;
  }

  state(document, head, preview) {
    return { document, preview: { ...preview, bytes: preview.bytes ? new Uint8Array(preview.bytes) : null }, canUndo: head.cursor > 0, canRedo: head.cursor < head.history.length - 1 };
  }

  async initialize(document, sources = new Map(), preview) {
    const rootDirectory = await this.rootDirectory();
    const destination = path.join(rootDirectory, requireId(document.id));
    const directory = await fs.mkdtemp(path.join(rootDirectory, '.creating-'));
    await fs.mkdir(path.join(directory, 'sources'), { mode: 0o700 });
    await fs.mkdir(path.join(directory, 'revisions'), { mode: 0o700 });
    for (const source of document.sources) {
      const bytes = sources.get(source.id);
      if (!bytes || hash(bytes) !== source.sha256) throw new Error('Invalid source for imported project.');
      await immutableWrite(path.join(directory, 'sources', `${source.sha256}.glb`), bytes);
    }
    const head = { schema: 1, id: document.id, history: [document.revision], cursor: 0 };
    const rendered = preview?.semanticRevision === document.revision ? preview : await this.build(directory, document);
    await immutableWrite(path.join(directory, 'revisions', `${document.revision}.json`), encodeDocument(document));
    await publishHead(directory, head);
    // A complete project becomes visible in one rename. Interrupted staging
    // folders cannot reserve a real project ID or appear in the project list.
    await fs.rename(directory, destination);
    return this.state(document, head, rendered);
  }

  create({ name = 'Untitled model', description = '', kind = 'other' } = {}) {
    return this.enqueue(() => this.initialize(createDocument({ id: randomUUID(), name, description, kind, sources: [] })));
  }

  importArchive(directory) {
    return this.enqueue(async () => {
      const { document, sources, preview } = await readMorphivArchive(directory);
      // An agent-edited archive can share the original project's ID. Keep both
      // revisions as separate local projects, with all source/part IDs intact.
      try {
        const current = await this.load(document.id);
        if (current.document.revision === document.revision) return this.state(current.document, current.head, await this.build(current.directory, current.document));
        return this.initialize(forkDocument(document, randomUUID()), sources, preview);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const existing = await fs.lstat(path.join(await this.rootDirectory(), document.id)).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      return this.initialize(existing ? forkDocument(document, randomUUID()) : document, sources, preview);
    });
  }

  async list() {
    const entries = await fs.readdir(await this.rootDirectory(), { withFileTypes: true });
    const result = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !ID.test(entry.name)) continue;
      try {
        const { document, directory } = await this.load(entry.name);
        const { mtimeMs } = await fs.stat(path.join(directory, 'head.json'));
        result.push({ id: document.id, name: document.name, revision: document.revision, kind: document.kind, sourceCount: activeSourceIds(document).length, updatedAt: mtimeMs });
      } catch { /* An interrupted or corrupted project remains on disk and cannot be edited. */ }
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  open(id) {
    return this.enqueue(async () => { const current = await this.load(id); return this.state(current.document, current.head, await this.build(current.directory, current.document)); });
  }

  async current(id, expectedRevision) {
    const current = await this.load(id);
    if (current.document.revision !== requireHash(expectedRevision)) throw new Error('Project changed. Reopen its current revision before editing.');
    return current;
  }

  async commit(current, document) {
    const preview = await this.build(current.directory, document);
    if (document.revision === current.document.revision) return this.state(document, current.head, preview);
    const head = { ...current.head, history: [...current.head.history.slice(0, current.head.cursor+1), document.revision], cursor: current.head.cursor+1 };
    if (head.history.length > MAX_HISTORY) throw new Error('This project has reached its revision limit.');
    await immutableWrite(path.join(current.revisions, `${document.revision}.json`), encodeDocument(document));
    await publishHead(current.directory, head);
    return this.state(document, head, preview);
  }

  add(id, expectedRevision, bytes, { name, provenance = {}, fitDimensions = null }) {
    return this.enqueue(async () => {
      const current = await this.current(id, expectedRevision);
      const data = Buffer.from(bytes);
      if (!data.length || data.length > MAX_BYTES) throw new Error('Source model must be under 256 MB.');
      const sourceName = String(name ?? 'Imported object').replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,512) || 'Imported object';
      const { source, sourceBounds } = await inspectSourceAndBounds(data, { id: randomUUID(), name: sourceName, provenance });
      const directory = await managedDirectory(current.directory, 'sources');
      let next = addSource(current.document, source, expectedRevision);
      if (!current.document.sources.length) {
        const metadata = {};
        if (current.document.name === 'Untitled model') metadata.name = source.name.replace(/\.glb$/i, '') || source.name;
        if (current.document.kind === 'other' && ['plant','hardscape'].includes(provenance.objectKind)) metadata.kind = provenance.objectKind;
        if (Object.keys(metadata).length) next = reviseDescription(next, metadata, next.revision);
      }
      if (fitDimensions) {
        const scale = dimensions.requestedScale(fitDimensions, sourceBounds.size);
        const translation = [0, -sourceBounds.min[1] * scale[1], 0];
        next = appendOperation(next, {kind:'set-transform', target:`${source.id}:root`, scale, translation}, next.revision);
      }
      await immutableWrite(path.join(directory, `${source.sha256}.glb`), data);
      return this.commit(current, next);
    });
  }

  apply(id, expectedRevision, operation) {
    return this.applyPlan(id, expectedRevision, [operation]);
  }

  applyPlan(id, expectedRevision, operations) {
    return this.enqueue(async () => {
      const current = await this.current(id, expectedRevision);
      if (!Array.isArray(operations) || operations.length < 1 || operations.length > 100) throw new Error('An AI edit plan must contain 1–100 typed operations.');
      let reader;
      const document = await prepareAnimationInventory(current.document, operations, async source => {
        reader ??= await this.sourceReader(current.directory, current.document);
        return reader(source);
      });
      // Materialize the entire plan before publishing any revision or changing history.
      return this.commit(current, appendOperations(document, operations, document.revision));
    });
  }

  applyRootTranslations(id, expectedRevision, operations) {
    return this.enqueue(async () => {
      const current = await this.current(id, expectedRevision);
      if (!Array.isArray(operations) || operations.length < 1 || operations.length > 510) {
        throw new Error('A root translation edit must contain 1–510 operations.');
      }
      const available = new Set(activeSourceIds(current.document).map(sourceId => `${sourceId}:root`));
      for (const operation of operations) {
        if (!operation || typeof operation !== 'object' || Object.keys(operation).length !== 3 ||
            !Object.hasOwn(operation, 'kind') || operation.kind !== 'set-transform' ||
            !Object.hasOwn(operation, 'target') || !available.delete(operation.target) ||
            !Object.hasOwn(operation, 'translation')) {
          throw new Error('Root translation edits require distinct active source roots and translation-only transforms.');
        }
      }
      return this.commit(current, appendOperations(current.document, operations, expectedRevision));
    });
  }

  revise(id, expectedRevision, metadata) {
    return this.enqueue(async () => {
      const current = await this.current(id, expectedRevision);
      return this.commit(current, reviseDescription(current.document, metadata, expectedRevision));
    });
  }

  moveHistory(id, expectedRevision, delta) {
    return this.enqueue(async () => {
      const current = await this.current(id, expectedRevision);
      if (![1,-1].includes(delta)) throw new Error('Invalid history operation.');
      const cursor = current.head.cursor + delta;
      if (cursor < 0 || cursor >= current.head.history.length) throw new Error('No revision in this direction.');
      const document = decodeDocument(await regularRead(path.join(current.revisions, `${requireHash(current.head.history[cursor])}.json`), MAX_JSON));
      if (document.id !== id || document.revision !== current.head.history[cursor]) throw new Error('Morphiv history revision mismatch.');
      const preview = await this.build(current.directory, document);
      const head = { ...current.head, cursor };
      await publishHead(current.directory, head);
      return this.state(document, head, preview);
    });
  }

  save(id, expectedRevision, destination) {
    return this.enqueue(async () => {
      const current = await this.current(id, expectedRevision);
      const sourceBytes = await this.sourceReader(current.directory, current.document);
      const preview = await this.build(current.directory, current.document);
      return writeMorphivArchive(destination, current.document, sourceBytes, preview);
    });
  }

  snapshot(id, expectedRevision) {
    return this.enqueue(async () => {
      const current = await this.current(id, expectedRevision);
      return { document: current.document, preview: await this.build(current.directory, current.document) };
    });
  }
}
