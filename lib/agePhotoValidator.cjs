'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const conventions = new Set(['biological-years', 'years-after-landscape-planting', 'nursery-stock-years', 'appearance-only']);
const privateReviewLicenses = new Set(['held-private-review', 'CC-BY-SA-3.0', 'CC-BY-SA-4.0']);
const licenses = new Set(['public-domain', 'CC0-1.0', 'CC-BY-2.0', 'CC-BY-4.0', 'owned', ...privateReviewLicenses]);
const sha256 = /^[a-f0-9]{64}$/;
const imageName = /^[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i;
const stages = new Set(['juvenile', 'established', 'mature-like', 'flowering', 'unknown']);
const phenologyStates = new Set(['vegetative', 'flowering', 'fruiting', 'dormant', 'unknown']);
const continuityStates = new Set(['same-specimen', 'same-colony-renewal', 'replacement', 'unknown']);
const propagationMethods = new Set(['seed','cutting','division','graft','layering','tissue-culture','other','unknown']);
const maxBytes = 32 * 1024 * 1024;

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${field}.`);
  return value.trim();
}

function httpsUrl(value, field) {
  const url = new URL(requireText(value, field));
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`Invalid ${field}.`);
  return url.href;
}

function exactIdentity(taxon) {
  if (!taxon || typeof taxon !== 'object' || !['species', 'cultivar'].includes(taxon.grain)) throw new Error('Reference must identify species or cultivar grain.');
  const scientificName = requireText(taxon.scientificName, 'scientific name');
  if (!/^[\p{L}-]+\s+[\p{L}-]+(?:\s+[\p{L}.-]+)*$/u.test(scientificName)) throw new Error('Use a botanical binomial with optional infraspecific rank.');
  const cultivar = taxon.grain === 'cultivar' ? requireText(taxon.cultivar, 'exact cultivar') : '';
  if (taxon.grain === 'species' && taxon.cultivar) throw new Error('Species-grain reference cannot claim cultivar identity.');
  return { grain: taxon.grain, scientificName, cultivar };
}

function canonicalIdentity(taxon) {
  const exact = exactIdentity(taxon);
  const normalize = value => value.normalize('NFC').replace(/\s+/g, ' ').toLowerCase();
  return [exact.grain, normalize(exact.scientificName), normalize(exact.cultivar)].join('|');
}

function optionalDate(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10)!==value) {
    throw new Error(`Invalid ${field}. Use the documented ISO calendar date.`);
  }
  return value;
}

function measurementRange(range, field) {
  if (!range || ![range.minimum,range.maximum].every(value=>Number.isFinite(value)&&value>0) ||
      range.minimum>range.maximum) throw new Error(`Invalid measured ${field} range.`);
  return {minimum:range.minimum,maximum:range.maximum};
}

function validateDocumentation(documentation) {
  if (!documentation || typeof documentation!=='object' || Array.isArray(documentation)) throw new Error('Invalid stage observation documentation.');
  const optionalText = (value,field) => value===undefined || value===null ? null : requireText(value,field);
  const plantedOn=optionalDate(documentation.plantedOn,'landscape planting date');
  const observedOn=optionalDate(documentation.observedOn,'specimen observation date');
  if (plantedOn && observedOn && plantedOn>observedOn) throw new Error('Specimen observation precedes planting.');
  const phenology=documentation.phenology ?? 'unknown';
  const continuity=documentation.continuity ?? 'unknown';
  const stockPropagation=documentation.stockPropagation ?? 'unknown';
  if (!phenologyStates.has(phenology) || !continuityStates.has(continuity)) throw new Error('Invalid observation phenology or specimen continuity.');
  if (!propagationMethods.has(stockPropagation)) throw new Error('Invalid planting stock propagation method.');
  const measured=documentation.dimensions;
  let dimensions=null;
  if (measured!==undefined && measured!==null) {
    if (!['m','cm','ft','in'].includes(measured.unit)) throw new Error('Invalid measured dimensions unit.');
    const basis=measured.basis ?? 'unknown';
    if (!['measured','estimated','unknown'].includes(basis)) throw new Error('Invalid dimension evidence basis.');
    dimensions={unit:measured.unit,height:measurementRange(measured.height,'height'),
      spread:measurementRange(measured.spread,'spread'),sourceUrl:httpsUrl(measured.sourceUrl,'measurement source URL'),
      basis,method:optionalText(measured.method,'dimension measurement method')};
  }
  return {specimenId:optionalText(documentation.specimenId,'specimen ID'),observedOn,plantedOn,
    plantingSourceUrl:documentation.plantingSourceUrl==null?null:httpsUrl(documentation.plantingSourceUrl,'planting source URL'),
    plantingStock:optionalText(documentation.plantingStock,'planting stock'),stockPropagation,site:optionalText(documentation.site,'observation site'),
    management:optionalText(documentation.management,'documented management'),phenology,continuity,dimensions};
}

function validateObservation(observation) {
  if (!observation || !conventions.has(observation.convention) || !stages.has(observation.appearance)) throw new Error('Use an explicit age convention and appearance label.');
  const label = requireText(observation.label, 'age/appearance label');
  const ageSourceUrl = httpsUrl(observation.ageSourceUrl, 'age evidence URL');
  const context = requireText(observation.context, 'age evidence context');
  const value = observation.ageYears;
  if (observation.convention === 'appearance-only') {
    if (value !== null) throw new Error('Appearance-only observations cannot assert an exact chronological age.');
  } else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 5000) {
    throw new Error('Age-specific observations require nonnegative finite age years.');
  }
  const result={ convention: observation.convention, label, ageYears: value, appearance: observation.appearance, ageSourceUrl, context };
  // Keep schema-1 contextual observations readable. Additional documentation is
  // source metadata for human review, never an automatically verified plant fact.
  if (observation.documentation!=null) result.documentation=validateDocumentation(observation.documentation);
  return result;
}

function isImage(bytes, extension) {
  if (extension === '.png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (extension === '.webp') return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  return bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
}

async function validateReferenceManifest(manifest, referenceDirectory, targetTaxon = null) {
  if (!manifest || manifest.schema !== 1 || !Array.isArray(manifest.references) || !manifest.references.length) throw new Error('Expected a nonempty schema-1 reference manifest.');
  const root = await fs.realpath(referenceDirectory);
  const target = targetTaxon ? canonicalIdentity(targetTaxon) : null;
  const seen = new Set();
  const references = [];
  for (const record of manifest.references) {
    const relativeFile = requireText(record.file, 'reference file');
    if (!imageName.test(relativeFile)) throw new Error('Reference path must be a simple local image filename.');
    const taxon = exactIdentity(record.taxon);
    const sourceUrl = httpsUrl(record.sourceUrl, 'source URL');
    const attribution = requireText(record.attribution, 'source attribution');
    if (!licenses.has(record.license)) throw new Error('Unknown reference license. Hold unverified rights for private review.');
    const licenseEvidenceUrl = httpsUrl(record.licenseEvidenceUrl, 'license evidence URL');
    if (!sha256.test(record.sha256) || seen.has(record.sha256)) throw new Error('Missing, invalid or duplicate exact image hash.');
    seen.add(record.sha256);
    if (!Array.isArray(record.observations) || !record.observations.length) throw new Error('Reference needs at least one explicit age or appearance observation.');
    const observations = record.observations.map(validateObservation);
    const file = await fs.realpath(path.join(root, relativeFile));
    if (path.dirname(file) !== root) throw new Error('Reference must stay within its local directory.');
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) throw new Error('Reference must be a regular image under 32 MB.');
    const bytes = await fs.readFile(file);
    if (bytes.length > maxBytes || createHash('sha256').update(bytes).digest('hex') !== record.sha256) throw new Error('Reference bytes fail SHA-256 integrity.');
    if (!isImage(bytes, path.extname(relativeFile).toLowerCase())) throw new Error('Reference image signature does not match its file extension.');
    references.push({ file: relativeFile, taxon, sourceUrl, attribution, license: record.license, licenseEvidenceUrl,
      sha256: record.sha256, observations, exactTaxonMatch: target === null ? null : canonicalIdentity(taxon) === target,
      usage: privateReviewLicenses.has(record.license) ? 'private-visual-review-only' : 'review-eligible-under-source-terms' });
  }
  return { schema: 1, references, status: 'Local provenance and byte integrity checked; botanical observations and license claims require human review.' };
}

module.exports = { validateReferenceManifest, canonicalIdentity };
