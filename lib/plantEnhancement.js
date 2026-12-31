/** Local Plant Enhancement versions. The original and every candidate are immutable files. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { normalizeGrowthReviewIssues } = require('./catalogHub');
const { assetIdentityReview } = require('./assetIdentityReview');
const { createHash, randomUUID } = require('node:crypto');

const ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SOURCE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.glb', '.usdz']);
const GLB_JSON = 0x4e4f534a;
const MAX_BYTES = 256 * 1024 * 1024;

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireId(id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid asset or version identifier.');
  return id;
}

function parseGlb(bytes) {
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length) {
    throw new Error('Unsupported or malformed GLB.');
  }
  const jsonLength = bytes.readUInt32LE(12);
  const end = 20 + jsonLength;
  if (bytes.readUInt32LE(16) !== GLB_JSON || end > bytes.length || jsonLength % 4) throw new Error('Malformed GLB JSON chunk.');
  const json = JSON.parse(bytes.subarray(20, end).toString('utf8'));
  if (!json || typeof json !== 'object' || json.asset?.version !== '2.0' || !Array.isArray(json.meshes) || !json.meshes.length) throw new Error('GLB must contain a glTF 2.0 mesh.');
  if (!Array.isArray(json.buffers) || json.buffers.length !== 1 || json.buffers[0].uri !== undefined || !Number.isSafeInteger(json.buffers[0].byteLength) || json.buffers[0].byteLength <= 0) throw new Error('GLB must contain one embedded binary buffer.');
  if (json.images !== undefined && (!Array.isArray(json.images) || json.images.some(image => image?.uri !== undefined))) throw new Error('External or URI-based images are not supported in the local workspace.');
  let binLength = null;
  for (let cursor = end; cursor < bytes.length;) {
    if (cursor + 8 > bytes.length) throw new Error('Malformed GLB chunk header.');
    const length = bytes.readUInt32LE(cursor);
    const type = bytes.readUInt32LE(cursor + 4);
    if (length % 4 || cursor + 8 + length > bytes.length || type === GLB_JSON) throw new Error('Malformed GLB binary chunk.');
    if (type === 0x004e4942) {
      if (binLength !== null || cursor !== end) throw new Error('GLB must contain exactly one leading BIN chunk.');
      binLength = length;
    }
    cursor += 8 + length;
  }
  if (binLength === null || binLength < json.buffers[0].byteLength || binLength - json.buffers[0].byteLength > 3) throw new Error('GLB binary size does not match its declared buffer.');
  return { json, remaining: bytes.subarray(end) };
}

function encodeGlb(json, remaining) {
  const raw = Buffer.from(JSON.stringify(json), 'utf8');
  const padded = Buffer.alloc(Math.ceil(raw.length / 4) * 4, 0x20);
  raw.copy(padded);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + padded.length + remaining.length, 8);
  header.writeUInt32LE(padded.length, 12);
  header.writeUInt32LE(GLB_JSON, 16);
  return Buffer.concat([header, padded, remaining]);
}

function range(value, min, max, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
  return value;
}

/** Change only the selected GLB material. Compressed geometry and all other chunks remain byte-identical. */
function editMaterial(bytes, recipe) {
  const { json, remaining } = parseGlb(bytes);
  const { materialIndex, alphaMode, alphaCutoff, roughness, metallic, normalScale } = recipe;
  if (!Number.isInteger(materialIndex) || materialIndex < 0 || !json.materials?.[materialIndex]) throw new Error('Choose a material in this model.');
  if ([alphaMode, alphaCutoff, roughness, metallic, normalScale].every(value => value === undefined)) throw new Error('Choose a material adjustment.');
  const material = json.materials[materialIndex];
  const before = JSON.parse(JSON.stringify(material));
  if (alphaMode !== undefined) {
    if (!['OPAQUE', 'MASK', 'BLEND'].includes(alphaMode)) throw new Error('Invalid alpha mode.');
    material.alphaMode = alphaMode;
  }
  if (alphaCutoff !== undefined) {
    if (material.alphaMode !== 'MASK') throw new Error('Alpha cutoff is only available in mask mode.');
    material.alphaCutoff = range(alphaCutoff, 0, 1, 'alpha cutoff');
  }
  if (roughness !== undefined || metallic !== undefined) {
    material.pbrMetallicRoughness ||= {};
    if (roughness !== undefined) material.pbrMetallicRoughness.roughnessFactor = range(roughness, 0, 1, 'roughness');
    if (metallic !== undefined) material.pbrMetallicRoughness.metallicFactor = range(metallic, 0, 1, 'metallic');
  }
  if (normalScale !== undefined) {
    if (!material.normalTexture) throw new Error('This material has no normal texture.');
    material.normalTexture.scale = range(normalScale, 0, 4, 'normal strength');
  }
  const output = encodeGlb(json, remaining);
  return { output, evidence: { materialIndex, before, after: material, preservedNonJsonChunksSha256: hash(remaining) } };
}

async function readSource(filePath) {
  const source = await fs.realpath(filePath);
  const ext = path.extname(source).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(ext)) throw new Error('Choose a PNG, JPG, GLB, or USDZ file.');
  const info = await fs.stat(source);
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Source must be a file under 256 MB.');
  const bytes = await fs.readFile(source);
  if (ext === '.glb') parseGlb(bytes);
  return { bytes, ext, name: path.basename(filePath) };
}

// The reviewed base belongs to an exact immutable candidate; a previously
// unchecked generated source or a later derivative cannot borrow that review.
function hasConfirmedBase(manifest, versionId) {
  const version = manifest.versions.find(item=>item.versionId===versionId);
  return Boolean(version && manifest.decisions.some(decision=>decision.action==='accept'&&decision.versionId===versionId&&decision.baseReview?.sourceSha256===version.sha256&&decision.baseReview.status==='needs-human-review'&&decision.plantOnlyBaseConfirmed&&hasBothBackgrounds(decision.baseReview.reviewedBackgrounds)));
}
function hasBothBackgrounds(backgrounds) {
  return Array.isArray(backgrounds)&&backgrounds.length===2&&backgrounds.includes('graphite')&&backgrounds.includes('light');
}
function hasCutoutLineage(manifest, versionId, reviewed) {
  const visited = new Set();
  let current = manifest.versions.find(version=>version.versionId===versionId);
  let confirmed = false;
  while (current && !visited.has(current.versionId)) {
    if (current.recipe === 'create-cutout' || current.recipe === 'base-cleanup') confirmed ||= hasConfirmedBase(manifest,current.versionId);
    if (current.recipe === 'create-cutout') {
      const original=manifest.versions.find(version=>version.versionId===manifest.originalVersionId);
      return current.parentVersionId===original?.versionId && current.parentSha256===original?.sha256 && (!reviewed || confirmed);
    }
    visited.add(current.versionId);
    const parent = manifest.versions.find(version=>version.versionId===current.parentVersionId);
    if (!parent || current.parentSha256!==parent.sha256) return false;
    current=parent;
  }
  return false;
}
function hasReviewedCutoutLineage(manifest, versionId) { return hasCutoutLineage(manifest,versionId,true); }
// Ground can survive resampling or restoration. The requirement persists down
// the entire derivative chain, even for ordinary imported catalog cutouts.
function needsBaseReview(manifest, versionId) {
  if (manifest.generatedCutout) return true;
  const visited=new Set();
  let current=manifest.versions.find(version=>version.versionId===versionId);
  while (current&&!visited.has(current.versionId)) {
    if (['create-cutout','regenerate','base-cleanup'].includes(current.recipe)) return true;
    if (!current.parentVersionId) return false;
    visited.add(current.versionId);
    const parent=manifest.versions.find(version=>version.versionId===current.parentVersionId);
    if (!parent||parent.sha256!==current.parentSha256) return true;
    current=parent;
  }
  return true;
}


class PlantWorkspace {
  constructor(root) {
    this.root = path.resolve(root);
    this.pending = Promise.resolve();
  }

  // The Electron main process owns all mutations. Serialize them so a decision cannot race a new candidate.
  enqueue(operation) {
    const next = this.pending.then(operation);
    this.pending = next.catch(() => {});
    return next;
  }

  async assetDir(assetId) {
    const root = await fs.realpath(this.root);
    const target = await fs.realpath(path.join(root, requireId(assetId)));
    if (path.dirname(target) !== root) throw new Error('Asset path is outside the workspace.');
    return target;
  }

  async saveManifest(dir, manifest) {
    const temporary = path.join(dir, `manifest-${randomUUID()}.tmp`);
    await fs.writeFile(temporary, JSON.stringify(manifest, null, 2), { flag: 'wx' });
    await fs.rename(temporary, path.join(dir, 'manifest.json'));
  }

  async load(assetId) {
    const dir = await this.assetDir(assetId);
    const manifestPath = await fs.realpath(path.join(dir, 'manifest.json'));
    if (path.dirname(manifestPath) !== dir) throw new Error('Manifest path is outside the workspace.');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (manifest.assetId !== assetId || manifest.schema !== 1) throw new Error('Invalid workspace manifest.');
    manifest.identityReview=assetIdentityReview(manifest);
    return { dir, manifest };
  }

  async importAsset(filePath, metadata = {}) {
    const source = await readSource(filePath);
    return this.importBytes(source, metadata);
  }

  async importBytes({ bytes, ext, name, referenceAr, generatedCandidate }, metadata = {}) {
    return this.enqueue(async () => {
      if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES || !SOURCE_EXTENSIONS.has(ext)) throw new Error('Invalid source asset.');
      if (ext === '.glb') parseGlb(bytes);
      if (generatedCandidate && (ext !== '.png' || !Buffer.isBuffer(generatedCandidate.bytes) || generatedCandidate.bytes.length < 33 || generatedCandidate.bytes.length > MAX_BYTES || !generatedCandidate.evidence || !generatedCandidate.bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || generatedCandidate.bytes[25] !== 6)) throw new Error('Invalid generated cutout.');
      const assetId = randomUUID();
      const versionId = randomUUID();
      await fs.mkdir(this.root, { recursive: true });
      const dir = path.join(this.root, assetId);
      await fs.mkdir(dir);
      const fileName = `${versionId}${ext}`;
      await fs.writeFile(path.join(dir, fileName), bytes, { flag: 'wx' });
      let arReference = null;
      if (Buffer.isBuffer(referenceAr) && referenceAr.length >= 4 && referenceAr.length <= MAX_BYTES && referenceAr.readUInt32LE(0) === 0x04034b50) {
        const arFileName = 'reference-ar.usdz';
        await fs.writeFile(path.join(dir, arFileName), referenceAr, { flag: 'wx' });
        arReference = { fileName: arFileName, sha256: hash(referenceAr), bytes: referenceAr.length, uri: metadata.arSourceUri || null };
      }
      const now = new Date().toISOString();
      const version = { versionId, fileName, sha256: hash(bytes), bytes: bytes.length, recipe: 'original', parentVersionId: null, createdAt: now };
      const manifest = {
        schema: 1, assetId, name: path.basename(name), kind: ext === '.glb' || ext === '.usdz' ? 'model3d' : 'cutout',
        catalogAssetId: typeof metadata.catalogAssetId === 'string' ? metadata.catalogAssetId.slice(0, 256) : null,
        catalogRecordId: typeof metadata.catalogRecordId === 'string' ? metadata.catalogRecordId.slice(0, 256) : null,
        plantName: metadata.plantName || null, botanicalName: metadata.botanicalName || null, cultivar: metadata.cultivar || null, category: metadata.category || null, catalogDescription: metadata.catalogDescription || null, visualTraits: metadata.visualTraits || null, growth: metadata.growth || null, growthSource: metadata.growthSource || null, formSource: typeof metadata.formSource === 'string' && metadata.formSource.trim() ? metadata.formSource : null, growthReviewIssues:normalizeGrowthReviewIssues(metadata.growthReviewIssues).filter(issue=>!issue.assetId||issue.assetId===metadata.catalogAssetId),
        provenance: metadata.sourceUri ? { uri: metadata.sourceUri, bucket: metadata.sourceBucket, license: metadata.license, catalogUpdateTime: metadata.catalogUpdateTime, placement: metadata.placement, arSourceUri: metadata.arSourceUri || null, arReferenceError: metadata.arReferenceError || null } : null,
        arReference, originalVersionId: versionId, acceptedVersionId: versionId, versions: [version], decisions: [],
      };
      if (generatedCandidate) {
        const candidateId = randomUUID(), candidateName = `${candidateId}.png`;
        await fs.writeFile(path.join(dir,candidateName),generatedCandidate.bytes,{flag:'wx'});
        manifest.generatedCutout = true;
        manifest.versions.push({versionId:candidateId,fileName:candidateName,sha256:hash(generatedCandidate.bytes),bytes:generatedCandidate.bytes.length,recipe:'create-cutout',parentVersionId:versionId,parentSha256:version.sha256,evidence:generatedCandidate.evidence,createdAt:now});
      }
      manifest.identityReview=assetIdentityReview(manifest);
      await this.saveManifest(dir, manifest);
      return manifest;
    });
  }

  async list() {
    await fs.mkdir(this.root, { recursive: true });
    const entries = await fs.readdir(this.root, { withFileTypes: true });
    const manifests = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
      try { manifests.push((await this.load(entry.name)).manifest); }
      catch (error) {
        manifests.push({ assetId: entry.name, unavailable: true, error: error.code === 'ENOENT' ? 'Import was interrupted before the manifest was published.' : 'Workspace asset metadata could not be read.' });
      }
    }
    return manifests;
  }

  async readArReference(assetId) {
    const { dir, manifest } = await this.load(assetId);
    if (!manifest.arReference) return null;
    if (manifest.arReference.fileName !== 'reference-ar.usdz') throw new Error('Invalid AR reference path.');
    const real = await fs.realpath(path.join(dir, manifest.arReference.fileName));
    if (path.dirname(real) !== dir || hash(await fs.readFile(real)) !== manifest.arReference.sha256) throw new Error('AR reference integrity check failed.');
    return real;
  }

  async readVersion(assetId, versionId) {
    const { dir, manifest } = await this.load(assetId);
    const version = manifest.versions.find(item => item.versionId === requireId(versionId));
    if (!version || !SOURCE_EXTENSIONS.has(path.extname(version.fileName)) || version.fileName !== `${versionId}${path.extname(version.fileName)}`) throw new Error('Version does not exist.');
    const real = await fs.realpath(path.join(dir, version.fileName));
    if (path.dirname(real) !== dir) throw new Error('Version path is outside the workspace.');
    const bytes = await fs.readFile(real);
    if (hash(bytes) !== version.sha256) throw new Error('Version integrity check failed.');
    return { bytes, version };
  }

  async createMaterialCandidate(assetId, parentVersionId, recipe) {
    return this.enqueue(async () => {
      const { dir, manifest } = await this.load(assetId);
      const { bytes, version: parent } = await this.readVersion(assetId, parentVersionId);
      if (!parent.fileName.endsWith('.glb')) throw new Error('Material repair requires a GLB.');
      const { output, evidence } = editMaterial(bytes, recipe);
      const versionId = randomUUID();
      const fileName = `${versionId}.glb`;
      await fs.writeFile(path.join(dir, fileName), output, { flag: 'wx' });
      const version = { versionId, fileName, sha256: hash(output), bytes: output.length, parentVersionId, parentSha256: parent.sha256, recipe: 'material', evidence, createdAt: new Date().toISOString() };
      manifest.versions.push(version);
      await this.saveManifest(dir, manifest);
      return manifest;
    });
  }

  async createPbrCandidate(assetId, parentVersionId, recipe) {
    const { bytes, version } = await this.readVersion(assetId, parentVersionId);
    if (!version.fileName.endsWith('.glb')) throw new Error('PBR map generation requires a GLB.');
    if (recipe?.operation === 'split-bark-leaf') {
      const { deriveMaterialSplit, deriveRoleMaterialSplit } = require('./plantPbr');
      const { output, evidence } = recipe.refineOptics === true ? await deriveRoleMaterialSplit(bytes) : deriveMaterialSplit(bytes);
      return this.createModelCandidate(assetId, parentVersionId, 'material-split', output, evidence);
    }
    const { output, evidence } = await require('./plantPbr').derivePbr(bytes, recipe);
    return this.createModelCandidate(assetId, parentVersionId, 'pbr-maps', output, evidence);
  }

  async createPbrMapCandidate(assetId, parentVersionId, recipe, imageBytes) {
    const { bytes, version } = await this.readVersion(assetId, parentVersionId);
    if (!version.fileName.endsWith('.glb')) throw new Error('PBR map attachment requires a GLB.');
    const { output, evidence } = await require('./plantPbr').derivePbrMapAttachment(bytes, recipe, imageBytes);
    return this.createModelCandidate(assetId, parentVersionId, 'pbr-map-attachment', output, evidence);
  }

  async createImageCandidate(assetId, parentVersionId, recipe, bytes, evidence, baseline) {
    return this.enqueue(async () => {
      const { dir, manifest } = await this.load(assetId);
      const { version: parent, bytes: parentBytes } = await this.readVersion(assetId, parentVersionId);
      if (manifest.generatedCutout && !hasReviewedCutoutLineage(manifest,parentVersionId)) throw new Error('Review and accept the generated transparent cutout before enhancing it.');
      if (recipe!=='regenerate'&&needsBaseReview(manifest,parentVersionId)&&!hasConfirmedBase(manifest,parentVersionId)) throw new Error('Review and confirm the parent plant-only base before enhancing it.');
      if (manifest.kind !== 'cutout' || !['restore','regenerate','upscale','detail'].includes(recipe) || !Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES || !bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Invalid image candidate.');
      const createVersion = async (data, variant, proof) => {
        const versionId = randomUUID(), fileName = `${versionId}.png`;
        await fs.writeFile(path.join(dir,fileName),data,{flag:'wx'});
        const version = {versionId,fileName,sha256:hash(data),bytes:data.length,parentVersionId,parentSha256:parent.sha256,recipe:variant,evidence:proof,createdAt:new Date().toISOString()};
        manifest.versions.push(version);
        return version;
      };
      if (baseline !== undefined) {
        if (recipe !== 'detail' || !Buffer.isBuffer(baseline) || baseline.length > MAX_BYTES ||
            !baseline.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
            hash(baseline) !== evidence?.baselineSha256) throw new Error('Invalid same-resolution restoration baseline.');
        const sharp = require('sharp');
        const input = data => sharp(data, { limitInputPixels: 4096 * 4096, failOn: 'error' });
        const [before, after, source] = await Promise.all([input(baseline).metadata(), input(bytes).metadata(), input(parentBytes).metadata()]);
        if (!before.hasAlpha || !after.hasAlpha || before.width !== after.width || before.height !== after.height ||
            JSON.stringify([before.width, before.height]) !== JSON.stringify(evidence.dimensions) ||
            JSON.stringify([source.width, source.height]) !== JSON.stringify(evidence.sourceDimensions)) {
          throw new Error('Restoration baseline and candidate dimensions do not match their source evidence.');
        }
        const [alphaBefore, alphaAfter] = await Promise.all([input(baseline).extractChannel('alpha').raw().toBuffer(), input(bytes).extractChannel('alpha').raw().toBuffer()]);
        if (!alphaBefore.equals(alphaAfter)) throw new Error('Restoration candidate changed the baseline opacity.');
        const existing = manifest.versions.find(version => version.recipe === 'upscale' &&
          version.parentVersionId === parentVersionId && version.parentSha256 === parent.sha256 && version.sha256 === evidence.baselineSha256);
        if (existing && !(await this.readVersion(assetId,existing.versionId)).bytes.equals(baseline)) throw new Error('Restoration comparison bytes have changed.');
        const comparison = existing || await createVersion(baseline, 'upscale', { method: 'Constrained resampling baseline for learned detail', dimensions: evidence.dimensions,
            sourceDimensions: evidence.sourceDimensions, sourceSha256: parent.sha256, scaledAlphaExact: evidence.scaledAlphaExact });
        evidence = { ...evidence, comparisonBaselineVersionId: comparison.versionId };
      }
      await createVersion(bytes, recipe, evidence);
      await this.saveManifest(dir,manifest);
      return manifest;
    });
  }

  async auditPlantBase(assetId, versionId) {
    const {bytes}=await this.readVersion(assetId,versionId);
    return require('./plantBase').auditBase(bytes);
  }

  async cleanPlantBase(assetId, parentVersionId, polygons) {
    return this.enqueue(async () => {
      const {dir,manifest}=await this.load(assetId);
      const {bytes,version:parent}=await this.readVersion(assetId,parentVersionId);
      if (manifest.kind!=='cutout' || !parent.fileName.endsWith('.png') || (manifest.generatedCutout&&!hasCutoutLineage(manifest,parentVersionId,false))) throw new Error('Select a transparent cutout for base cleanup.');
      const result=await require('./plantBase').trimBase(bytes,polygons);
      const versionId=randomUUID(),fileName=`${versionId}.png`;
      await fs.writeFile(path.join(dir,fileName),result.bytes,{flag:'wx'});
      const candidate={versionId,fileName,sha256:hash(result.bytes),bytes:result.bytes.length,parentVersionId,parentSha256:parent.sha256,recipe:'base-cleanup',evidence:{...result.evidence,baseAudit:result.evidence.auditAfter},createdAt:new Date().toISOString()};
      manifest.versions.push(candidate);
      await this.saveManifest(dir,manifest);
      return manifest;
    });
  }

  async createModelCandidate(assetId, parentVersionId, recipe, bytes, evidence) {
    return this.enqueue(async () => {
      const { dir, manifest } = await this.load(assetId);
      const { version: parent } = await this.readVersion(assetId, parentVersionId);
      if (manifest.kind !== 'model3d' || !['texture','geometry','pbr-maps','pbr-map-attachment','material-split'].includes(recipe) || !Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES) throw new Error('Invalid model candidate.');
      parseGlb(bytes);
      const versionId = randomUUID(), fileName = `${versionId}.glb`;
      await fs.writeFile(path.join(dir,fileName),bytes,{flag:'wx'});
      manifest.versions.push({versionId,fileName,sha256:hash(bytes),bytes:bytes.length,parentVersionId,parentSha256:parent.sha256,recipe,evidence,createdAt:new Date().toISOString()});
      await this.saveManifest(dir,manifest);
      return manifest;
    });
  }

  async decide(assetId, versionId, action, plantOnlyBaseConfirmed = false, reviewedBackgrounds = []) {
    return this.enqueue(async () => {
      if (!['accept', 'reject', 'rollback'].includes(action)) throw new Error('Invalid review decision.');
      const { dir, manifest } = await this.load(assetId);
      const {bytes,version}=await this.readVersion(assetId, versionId);
      if (action==='accept' && version.recipe==='detail' && version.evidence?.baselineSha256) {
        const comparison = manifest.versions.find(item=>item.versionId===version.evidence.comparisonBaselineVersionId);
        if (!comparison || comparison.recipe!=='upscale' || comparison.parentVersionId!==version.parentVersionId ||
            comparison.parentSha256!==version.parentSha256 || comparison.sha256!==version.evidence.baselineSha256) throw new Error('Verify the exact restoration comparison before accepting.');
        await this.readVersion(assetId,comparison.versionId);
      }
      let baseReview=null;
      if (action==='accept'&&manifest.kind==='cutout'&&needsBaseReview(manifest,versionId)) {
        if (manifest.generatedCutout&&!hasCutoutLineage(manifest,versionId,false)) throw new Error('Review the transparent cutout before accepting a generated plant.');
        if (manifest.generatedCutout&&!['create-cutout','base-cleanup'].includes(version.recipe)&&!hasReviewedCutoutLineage(manifest,version.parentVersionId)) throw new Error('Review the generated cutout before accepting a derivative.');
        if (!['create-cutout','regenerate','base-cleanup'].includes(version.recipe)&&needsBaseReview(manifest,version.parentVersionId)&&!hasConfirmedBase(manifest,version.parentVersionId)) throw new Error('Review and confirm the parent plant-only base before accepting a derivative.');
        baseReview=await require('./plantBase').auditBase(bytes);
        if (baseReview.status==='base-risk') throw new Error('Possible broad root ball or earthy base detected. Remove the unwanted base or regenerate before accepting.');
        if (plantOnlyBaseConfirmed!==true) throw new Error('Confirm the plant-only base after checking both backgrounds.');
        if (!hasBothBackgrounds(reviewedBackgrounds)) throw new Error('Inspect this candidate on both graphite and light backgrounds before accepting.');
        baseReview={...baseReview,reviewedBackgrounds:['graphite','light']};
      }
      const before = manifest.acceptedVersionId;
      if (action === 'reject' && versionId === before) throw new Error('Choose a previous reviewed version to roll back first.');
      if (action === 'rollback' && versionId !== manifest.originalVersionId && !manifest.decisions.some(decision => decision.action === 'accept' && decision.versionId === versionId)) throw new Error('Rollback requires a previously accepted version.');
      if (action === 'accept' || action === 'rollback') manifest.acceptedVersionId = versionId;
      manifest.decisions.push({ action, versionId, previousAcceptedVersionId: before, acceptedVersionId: manifest.acceptedVersionId, ...(baseReview?{baseReview,plantOnlyBaseConfirmed:true}:{}), decidedAt: new Date().toISOString() });
      await this.saveManifest(dir, manifest);
      return manifest;
    });
  }
}

module.exports = { PlantWorkspace, editMaterial, parseGlb, encodeGlb, hasReviewedCutoutLineage, hasConfirmedBase, needsBaseReview, inspectPbr: bytes => require('./plantPbr').inspectPbr(bytes) };
