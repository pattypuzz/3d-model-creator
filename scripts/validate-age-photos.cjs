'use strict';
const fs = require('node:fs/promises');
const { validateReferenceManifest, canonicalIdentity } = require('../lib/agePhotoValidator.cjs');
module.exports = { validateReferenceManifest, canonicalIdentity };

if (require.main === module) {
  (async () => {
    const [manifestPath, referenceDirectory] = process.argv.slice(2);
    if (!manifestPath || !referenceDirectory) throw new Error('Usage: node validate-age-photos.cjs MANIFEST_JSON REFERENCE_DIRECTORY');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const validated = await validateReferenceManifest(manifest, referenceDirectory);
    process.stdout.write(JSON.stringify(validated, null, 2) + '\n');
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
