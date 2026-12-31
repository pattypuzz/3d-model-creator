const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sharp = require('sharp');
const { PlantWorkspace } = require('../lib/plantEnhancement');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function png(size, green) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 1; y < size - 1; y++) for (let x = 1; x < size - 1; x++) {
    const i = (y * size + x) * 4;
    pixels[i] = 70; pixels[i+1] = green; pixels[i+2] = 50; pixels[i+3] = 255;
  }
  return sharp(pixels, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

test('learned cutout binds same-resolution baseline and retains original approval', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cutout-detail-baseline-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = new PlantWorkspace(path.join(root, 'workspace'));
  const original = await png(8, 110), baseline = await png(16, 110), candidate = await png(16, 114);
  const imported = await workspace.importBytes({ bytes: original, ext: '.png', name: 'Test cutout' });
  const evidence = { dimensions: [16, 16], sourceDimensions: [8, 8], baselineSha256: sha(baseline), scaledAlphaExact: true };
  await assert.rejects(workspace.createImageCandidate(imported.assetId, imported.originalVersionId, 'detail', candidate, { ...evidence, baselineSha256: sha(original) }, baseline), /Invalid same-resolution/);
  const result = await workspace.createImageCandidate(imported.assetId, imported.originalVersionId, 'detail', candidate, evidence, baseline);
  const learned = result.versions.at(-1);
  const comparison = result.versions.find(v => v.versionId === learned.evidence.comparisonBaselineVersionId);
  assert.equal(comparison.recipe, 'upscale'); assert.equal(comparison.sha256, sha(baseline));
  assert.equal(comparison.parentVersionId, imported.originalVersionId);
  assert.equal(learned.parentVersionId, imported.originalVersionId);
  assert.equal(result.acceptedVersionId, imported.originalVersionId);
  assert.deepEqual((await workspace.readVersion(imported.assetId, comparison.versionId)).bytes, baseline);
  assert.deepEqual((await workspace.readVersion(imported.assetId, learned.versionId)).bytes, candidate);
  const repeated = await workspace.createImageCandidate(imported.assetId, imported.originalVersionId, 'detail', candidate, evidence, baseline);
  assert.equal(repeated.versions.filter(v => v.recipe === 'upscale').length, 1);
  assert.equal(repeated.versions.at(-1).evidence.comparisonBaselineVersionId, comparison.versionId);
  assert.equal(repeated.acceptedVersionId, imported.originalVersionId);
});
