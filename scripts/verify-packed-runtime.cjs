/** Fail the package before signing if essential locked runtime dependencies are missing. */
const path = require('node:path');
const fs = require('node:fs');
const asar = require('@electron/asar');
const lock = require('../package-lock.json');
const { Arch } = require('builder-util');

const required = [
  '@fal-ai/client', '@msgpack/msgpack', 'eventsource-parser', 'robot3',
  '@gltf-transform/core', '@gltf-transform/extensions', '@gltf-transform/functions', 'meshoptimizer', 'sharp', 'three',
];
function verifyPackedRuntime(archive, architecture) {
  if (!['arm64','x64'].includes(architecture)) throw new Error('A supported macOS package architecture is required.');
  const sharpNative = `@img/sharp-darwin-${architecture}`;
  const libvips = `@img/sharp-libvips-darwin-${architecture}`;
  for (const name of [...required, sharpNative, libvips]) {
    const packagePath = `node_modules/${name}/package.json`;
    const expected = lock.packages[`node_modules/${name}`]?.version;
    let actual;
    try { actual = JSON.parse(asar.extractFile(archive, packagePath)).version; }
    catch { throw new Error(`Packaged dependency missing: ${name}`); }
    if (!expected || expected !== actual) throw new Error(`Packaged dependency version mismatch: ${name}`);
  }
  const essentialEntries = {
    '@msgpack/msgpack': ['dist.cjs/index.cjs', 'dist.esm/index.mjs'],
    'eventsource-parser': ['dist/index.cjs', 'dist/index.js', 'dist/stream.cjs', 'dist/stream.js'],
    'robot3': ['dist/machine.js', 'machine.js'],
  };
  for (const [name, entries] of Object.entries(essentialEntries)) {
    for (const entry of entries) {
      try { if (!asar.extractFile(archive, `node_modules/${name}/${entry}`).length) throw new Error('empty'); }
      catch { throw new Error(`Packaged dependency entry point missing: ${name}/${entry}`); }
    }
  }
  const directory = archive + '.unpacked';
  const sharpVersion = lock.packages[`node_modules/${sharpNative}`].version;
  const sharpPath = path.join(directory, 'node_modules', sharpNative, 'lib', `sharp-darwin-${architecture}-${sharpVersion}.node`);
  if (!asar.extractFile(archive, `node_modules/${sharpNative}/index.cjs`).length) throw new Error(`Packaged ${architecture} Sharp loader is missing.`);
  const libvipsDirectory = path.join(directory, 'node_modules', libvips, 'lib');
  const libraries = fs.readdirSync(libvipsDirectory).filter(name => /^libvips-cpp\.[0-9.]+\.dylib$/.test(name));
  if (libraries.length !== 1) throw new Error(`Packaged ${architecture} libvips library is missing or ambiguous.`);
  for (const binary of [sharpPath, path.join(libvipsDirectory, libraries[0])]) {
    const header = Buffer.alloc(8);
    const descriptor = fs.openSync(binary, 'r');
    try {
      if (fs.readSync(descriptor, header, 0, header.length, 0) !== header.length || header.readUInt32LE(0) !== 0xfeedfacf ||
          header.readUInt32LE(4) !== (architecture === 'arm64' ? 0x0100000c : 0x01000007)) {
        throw new Error(`Packaged Mach-O architecture mismatch: ${path.basename(binary)}`);
      }
    } finally { fs.closeSync(descriptor); }
  }
  for (const worker of ['detail_cutout.py', 'animation_geometry.py', 'catalog_blender_glb2usdz.py']) {
    if (!fs.statSync(path.join(directory, 'lib', 'plant-worker', worker)).isFile()) throw new Error(`Missing unpacked runtime worker: ${worker}`);
  }
  const notices = ['README.md', 'robot3-0.4.1-LICENSE.txt', 'sharp-libvips-v1.3.5-NOTICES.md',
    'sharp-libvips-v1.3.5-packing-LICENSE.txt', 'LGPL-3.0.txt', 'GPL-3.0.txt'];
  for (const name of notices) {
    const relative = `docs/third-party/${name}`;
    const expected = fs.readFileSync(path.join(__dirname, '..', relative));
    try { if (!asar.extractFile(archive, relative).equals(expected)) throw new Error('different bytes'); }
    catch { throw new Error(`Packaged license notice missing or changed: ${name}`); }
  }
  console.log(`Verified ${required.length + 2} packaged dependency versions, ${architecture} Sharp and libvips Mach-O binaries, essential native worker paths and ${notices.length} supplemental license notices.`);
}
module.exports = async context => {
  if (context.electronPlatformName !== 'darwin') return;
  const archive = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources', 'app.asar');
  verifyPackedRuntime(archive, Arch[context.arch]);
};
if (require.main === module) verifyPackedRuntime(path.resolve(process.argv[2]), process.argv[3] || process.arch);
