const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { validateReferenceManifest, canonicalIdentity } = require('./agePhotoValidator.cjs');

const manifestIdPattern = /^photos-[a-f0-9-]{36}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const years = {atPlanting:0,year1:1,year3:3,year5:5,year10:10,year20:20,mature:null};
const mimeTypes = {'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp'};
const maxManifestSize = 1024 * 1024;
const maxPhotoSize = 32 * 1024 * 1024;

function targetTaxon(manifest) {
  const cultivar = manifest.cultivar || '';
  return { grain:cultivar ? 'cultivar' : 'species', scientificName:manifest.botanicalName, cultivar };
}

function taxonScope(reference,target) {
  if (reference.exactTaxonMatch) return 'exact-taxon';
  if (target.grain === 'cultivar' && reference.taxon.grain === 'species' &&
      canonicalIdentity(reference.taxon) === canonicalIdentity({grain:'species',scientificName:target.scientificName}))
    return 'species-context-only';
  throw new Error('Every photo must match the exact catalog taxon or its species-level context.');
}

function scopeReferences(references,target) {
  return references.map(reference => ({...reference,taxonScope:taxonScope(reference,target)}));
}

function assignStages(references) {
  const assignments = Object.fromEntries(Object.keys(years).map(key => [key, []]));
  for (const reference of references) {
    const distinctLandscapeAges = new Set(reference.observations
      .filter(observation => observation.convention === 'years-after-landscape-planting' && Number.isFinite(observation.ageYears))
      .map(observation => observation.ageYears));
    reference.observations.forEach((observation, observationIndex) => {
      const chronological = reference.taxonScope === 'exact-taxon' && distinctLandscapeAges.size === 1 && observation.convention === 'years-after-landscape-planting';
      // Only exact elapsed landscape years can identify a timed stage. Never convert
      // biological or nursery ages into years since planting.
      let keys = chronological
        ? Object.keys(years).filter(key => years[key] === observation.ageYears)
        : [];
      let match = 'exact-landscape-age';
      if (!keys.length) {
        match = reference.taxonScope === 'species-context-only' ? 'species-context-only' : 'appearance-context-only';
        keys = {juvenile:['atPlanting','year1'],established:['year3','year5'],
          'mature-like':['mature'], flowering:[],unknown:[]}[observation.appearance] || [];
      }
      for (const key of keys) assignments[key].push({sha256:reference.sha256,observationIndex,match,usage:reference.usage});
    });
  }
  return assignments;
}

const metresPerUnit = {m:1,cm:.01,ft:.3048,in:.0254};
const knownText = value => typeof value==='string' && value.trim() &&
  !/^(?:unknown|unspecified|not reported|not documented|n\/?a|none reported)$/i.test(value.trim());

function documentedStageAppearance(reference,assignment,key,evidence) {
  const observation=reference.observations?.[assignment.observationIndex];
  const documentation=observation?.documentation;
  if (reference.taxonScope!=='exact-taxon' || !documentation ||
      ![documentation.specimenId,documentation.site,documentation.management].every(knownText) ||
      !documentation.observedOn || !documentation.dimensions ||
      !['vegetative','flowering','fruiting','dormant'].includes(documentation.phenology)) return null;
  const actual=evidence.actual;
  const {height,spread,unit,basis,method}=documentation.dimensions;
  if (basis!=='measured' || !knownText(method)) return null;
  const scale=metresPerUnit[unit];
  // Only absorb the same serialization tolerance used by the stage worker.
  // A botanical size discrepancy must be addressed by the evidence or projection.
  const tolerance=Math.max(.0001,(actual?.heightM||0)*.001);
  const within=(value,range)=>Number.isFinite(value) && value>0 &&
    value>=range.minimum*scale-tolerance && value<=range.maximum*scale+tolerance;
  if (!height || !spread || !within(actual?.heightM,height) || !within(actual?.spreadM,spread)) return null;
  if (evidence.componentMorphology?.seasonProfile==='vegetative' && documentation.phenology!=='vegetative') return null;
  if (evidence.componentMorphology?.retainedInferredFlowerGroups>0 && documentation.phenology!=='flowering') return null;
  if (key==='mature') return observation.appearance==='mature-like' ? {...documentation,photoSha256:reference.sha256} : null;

  if (assignment.match!=='exact-landscape-age' || observation.convention!=='years-after-landscape-planting' ||
      observation.ageYears!==years[key] || !knownText(documentation.plantingStock) || !documentation.plantedOn ||
      !documentation.plantingSourceUrl || !knownText(documentation.stockPropagation) ||
      !['same-specimen','same-colony-renewal'].includes(documentation.continuity)) return null;
  if (evidence.componentMorphology?.growthScenario==='seed-grown-iris' && documentation.stockPropagation!=='seed') return null;
  // A whole-year report can be rounded. Check its dated interval accordingly;
  // the installation itself must be observed on the planting date.
  const elapsed=(Date.parse(documentation.observedOn)-Date.parse(documentation.plantedOn))/86400000/365.2425;
  if (elapsed<0 || !Number.isFinite(elapsed) || (key==='atPlanting' ? elapsed!==0 : Math.round(elapsed)!==years[key])) return null;
  return {...documentation,photoSha256:reference.sha256};
}

function documentedRepeatedAppearance(observations) {
  if (!observations.length || observations.some(observation=>!observation)) return false;
  if (new Set(observations.map(observation=>observation.observedOn)).size!==observations.length ||
      new Set(observations.map(observation=>observation.photoSha256)).size!==observations.length ||
      observations.some(observation=>!observation.photoSha256)) return false;
  const first=observations[0];
  // Repeated geometry is consistent with a stable mature envelope only if
  // documented observed appearances follow the same plant or renewing colony.
  return ['same-specimen','same-colony-renewal'].includes(first.continuity) && observations.every(observation=>
    observation.specimenId===first.specimenId && observation.site===first.site &&
    observation.plantedOn===first.plantedOn && Boolean(observation.plantedOn) &&
    observation.stockPropagation===first.stockPropagation && knownText(observation.stockPropagation) &&
    observation.phenology===first.phenology && observation.continuity===first.continuity);
}

async function readBoundFile(directory, name, digest, maxBytes) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(name)) throw new Error('Invalid photo reference filename.');
  const file = path.join(directory,name);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new Error('Invalid photo reference file.');
  if (await fs.realpath(file) !== file) throw new Error('Invalid photo reference path.');
  const bytes = await fs.readFile(file);
  if (bytes.length > maxBytes || hash(bytes) !== digest) throw new Error('Photo reference integrity check failed.');
  return bytes;
}

async function importPhotos(root, manifestFile, catalogManifest) {
  const target = targetTaxon(catalogManifest);
  canonicalIdentity(target);
  const file = await fs.realpath(manifestFile);
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > maxManifestSize) throw new Error('Choose a local photo reference manifest under 1 MB.');
  const raw = await fs.readFile(file);
  if (raw.length > maxManifestSize) throw new Error('Photo reference manifest exceeds 1 MB.');
  const parsed = JSON.parse(raw.toString('utf8'));
  if (!Array.isArray(parsed.references) || parsed.references.length > 32) throw new Error('Import up to 32 photo references.');
  const localRoot = path.dirname(file);
  const validated = await validateReferenceManifest(parsed, localRoot, target);
  validated.references = scopeReferences(validated.references,target);
  await fs.mkdir(root,{recursive:true});
  const base = await fs.realpath(root);
  const id = 'photos-'+randomUUID();
  const directory = path.join(base,id);
  await fs.mkdir(directory,{mode:0o700});
  for (const record of validated.references) {
    const image = await fs.realpath(path.join(localRoot, record.file));
    if (path.dirname(image) !== localRoot) throw new Error('Reference image has moved outside its directory.');
    const bytes = await readBoundFile(localRoot,path.basename(image),record.sha256,maxPhotoSize);
    await fs.writeFile(path.join(directory,record.file),bytes,{flag:'wx',mode:0o400});
  }
  const receipt = {schema:1,id,target,catalogRecordId:catalogManifest.catalogRecordId,
    importedAt:new Date().toISOString(),originalManifestSha256:hash(raw),...validated,
    assignments:assignStages(validated.references)};
  const bytes = Buffer.from(JSON.stringify(receipt));
  await fs.writeFile(path.join(directory,'manifest.json'),bytes,{flag:'wx',mode:0o400});
  return {...receipt,manifestSha256:hash(bytes)};
}

async function loadPhotos(root, id, expected = null, catalogManifest = null, verifyImages = true) {
  if (typeof id !== 'string' || !manifestIdPattern.test(id)) throw new Error('Invalid photo reference set ID.');
  const base = await fs.realpath(root);
  const directory = await fs.realpath(path.join(base,id));
  if (directory !== path.join(base,id)) throw new Error('Invalid photo reference set directory.');
  const manifestFile = path.join(directory,'manifest.json');
  const stat = await fs.lstat(manifestFile);
  if (!stat.isFile() || stat.size > maxManifestSize || await fs.realpath(manifestFile) !== manifestFile) throw new Error('Invalid photo reference manifest path.');
  const bytes = await fs.readFile(manifestFile);
  const digest = hash(bytes);
  if (expected && digest !== expected) throw new Error('Photo reference manifest integrity check failed.');
  const receipt = JSON.parse(bytes.toString('utf8'));
  if (receipt.schema !== 1 || receipt.id !== id) throw new Error('Invalid photo reference manifest.');
  const verified = verifyImages ? await validateReferenceManifest(receipt,directory,receipt.target) : receipt;
  verified.references = scopeReferences(verified.references,receipt.target);
  if (JSON.stringify(verified.references) !== JSON.stringify(receipt.references)) throw new Error('Reference taxon scope or metadata integrity check failed.');
  if (catalogManifest && (receipt.catalogRecordId !== catalogManifest.catalogRecordId ||
    canonicalIdentity(receipt.target) !== canonicalIdentity(targetTaxon(catalogManifest))))
    throw new Error('Photo references belong to another exact catalog taxon.');

  if (JSON.stringify(assignStages(verified.references)) !== JSON.stringify(receipt.assignments)) throw new Error('Reference stage assignment integrity check failed.');
  return {directory,receipt:{...receipt,manifestSha256:digest}};
}

async function readPhoto(root, id, expected, sha256) {
  const {directory,receipt} = await loadPhotos(root,id,expected,null,false);
  const reference = receipt.references.find(record => record.sha256 === sha256);
  if (!reference) throw new Error('Photo reference unavailable.');
  return {bytes:await readBoundFile(directory,reference.file,reference.sha256,maxPhotoSize),
    mimeType:mimeTypes[path.extname(reference.file).toLowerCase()]};
}

module.exports = {importPhotos,loadPhotos,readPhoto,documentedStageAppearance,documentedRepeatedAppearance};
