'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { validateReferenceManifest } = require('./validate-age-photos.cjs');

const exampleUrl = 'https://example.org/synthetic-reference';
const image = Buffer.from([255, 216, 255, 217]); // Minimal signature fixture, intentionally not a real photograph.
const species = { grain: 'species', scientificName: 'Pinus strobus' };
const observation = {
  convention: 'nursery-stock-years', ageYears: 2, label: '2-0', appearance: 'juvenile',
  ageSourceUrl: exampleUrl, context: 'Synthetic nursery observation.',
};

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'growth-photo-validator-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const refs = path.join(root, 'refs');
  await fs.mkdir(refs);
  await fs.writeFile(path.join(refs, 'pine.jpg'), image);
  const record = {
    file: 'pine.jpg', taxon: species, sourceUrl: exampleUrl, attribution: 'Synthetic author',
    license: 'public-domain', licenseEvidenceUrl: exampleUrl,
    sha256: createHash('sha256').update(image).digest('hex'), observations: [observation],
  };
  return { root, refs, record, manifest: { schema: 1, references: [record] } };
}

test('validates local hash, exact species and age convention', async t => {
  const { refs, manifest } = await fixture(t);
  const result = await validateReferenceManifest(manifest, refs, species);
  assert.equal(result.references[0].exactTaxonMatch, true);
  assert.equal(result.references[0].observations[0].convention, 'nursery-stock-years');
  assert.match(result.status, /require human review/);
});

test('does not let a species photograph establish cultivar identity', async t => {
  const { refs, manifest } = await fixture(t);
  const target = { grain: 'cultivar', scientificName: 'Pinus strobus', cultivar: 'Synthetic Cultivar' };
  const result = await validateReferenceManifest(manifest, refs, target);
  assert.equal(result.references[0].exactTaxonMatch, false);
});

test('retains restricted rights and unknown age without promotion', async t => {
  const { refs, record, manifest } = await fixture(t);
  record.license = 'held-private-review';
  record.observations = [{ ...observation, convention: 'appearance-only', ageYears: null, appearance: 'mature-like' }];
  const result = await validateReferenceManifest(manifest, refs);
  assert.equal(result.references[0].usage, 'private-visual-review-only');
  assert.equal(result.references[0].observations[0].ageYears, null);
  record.observations[0].ageYears = 20;
  await assert.rejects(validateReferenceManifest(manifest, refs), /cannot assert/);
});

test('preserves ShareAlike provenance and limits both versions to private review', async t => {
  const { refs, record, manifest } = await fixture(t);
  record.usage = 'review-eligible-under-source-terms';
  for (const license of ['CC-BY-SA-3.0', 'CC-BY-SA-4.0']) {
    record.license = license;
    const { references: [photo] } = await validateReferenceManifest(manifest, refs);
    assert.equal(photo.license, license);
    assert.equal(photo.attribution, record.attribution);
    assert.equal(photo.licenseEvidenceUrl, record.licenseEvidenceUrl);
    assert.equal(photo.usage, 'private-visual-review-only');
  }
  record.license = 'CC-BY-SA';
  await assert.rejects(validateReferenceManifest(manifest, refs), /Unknown reference license/);
  for (const license of ['public-domain', 'CC0-1.0', 'CC-BY-2.0', 'CC-BY-4.0', 'owned']) {
    record.license = license;
    const { references: [photo] } = await validateReferenceManifest(manifest, refs);
    assert.equal(photo.usage, 'review-eligible-under-source-terms');
  }
});

test('rejects unsupported age/rights, invalid source URL and missing exact cultivar', async t => {
  const { refs, record, manifest } = await fixture(t);
  record.observations = [{ ...observation, convention: 'guess' }];
  await assert.rejects(validateReferenceManifest(manifest, refs), /explicit age convention/);
  record.observations = [{ ...observation, ageYears: -1 }];
  await assert.rejects(validateReferenceManifest(manifest, refs), /nonnegative finite/);
  record.observations = [observation];
  record.license = 'unsure';
  await assert.rejects(validateReferenceManifest(manifest, refs), /Unknown reference license/);
  record.license = 'public-domain';
  record.sourceUrl = 'file:///tmp/pine.jpg';
  await assert.rejects(validateReferenceManifest(manifest, refs), /Invalid source URL/);
  record.sourceUrl = exampleUrl;
  record.taxon = { grain: 'cultivar', scientificName: 'Pinus strobus' };
  await assert.rejects(validateReferenceManifest(manifest, refs), /exact cultivar/);
});

test('rejects stale image hash and duplicate picture under new filename', async t => {
  const { refs, record, manifest } = await fixture(t);
  await fs.writeFile(path.join(refs, 'pine.jpg'), Buffer.from([255, 216, 255, 0]));
  await assert.rejects(validateReferenceManifest(manifest, refs), /SHA-256 integrity/);
  await fs.writeFile(path.join(refs, 'pine.jpg'), image);
  await fs.writeFile(path.join(refs, 'copy.jpg'), image);
  manifest.references.push({ ...record, file: 'copy.jpg' });
  await assert.rejects(validateReferenceManifest(manifest, refs), /duplicate exact image hash/);
});

test('rejects traversal and symlink escapes to another fixture file', async t => {
  const { root, refs, record, manifest } = await fixture(t);
  await fs.writeFile(path.join(root, 'outside.jpg'), image);
  record.file = '../outside.jpg';
  await assert.rejects(validateReferenceManifest(manifest, refs), /simple local image filename/);
  await fs.symlink(path.join(root, 'outside.jpg'), path.join(refs, 'link.jpg'));
  record.file = 'link.jpg';
  await assert.rejects(validateReferenceManifest(manifest, refs), /stay within/);
});

test('rejects a wrong image signature even with a valid hash', async t => {
  const { refs, record, manifest } = await fixture(t);
  const bytes = Buffer.from('synthetic invalid image');
  await fs.writeFile(path.join(refs, 'pine.jpg'), bytes);
  record.sha256 = createHash('sha256').update(bytes).digest('hex');
  await assert.rejects(validateReferenceManifest(manifest, refs), /signature/);
});
