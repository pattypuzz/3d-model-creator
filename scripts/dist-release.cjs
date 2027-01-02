/** Explicit Developer ID distribution workflow. Never falls back to local QA signing. */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

function run(command, args, options = {}) {
  return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
}
function preflight() {
  if (process.platform !== 'darwin') throw new Error('Developer ID distribution needs macOS.');
  const identities = run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']);
  if (!/Developer ID Application:/.test(identities)) throw new Error('No usable Developer ID Application signing identity in the current Keychain.');
  const identity = process.env.CSC_NAME;
  if (!identity || !identity.startsWith('Developer ID Application: ') || !identities.split('\n').some(line => line.includes(`"${identity}"`))) {
    throw new Error('Set CSC_NAME to the exact authorized Developer ID Application identity in the current Keychain.');
  }
  // A profile keeps passwords and API keys outside this script and its logs.
  if (!process.env.APPLE_KEYCHAIN_PROFILE) throw new Error('Set APPLE_KEYCHAIN_PROFILE to an existing authorized notarytool profile.');
  if (['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'].some(name => process.env[name])) {
    throw new Error('Use the authorized Keychain profile alone for this release workflow.');
  }
  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY === 'false') throw new Error('Developer ID identity discovery is disabled.');
  run('/usr/bin/xcrun', ['--find', 'notarytool']);
  run('/usr/bin/xcrun', ['--find', 'stapler']);
  const lock = require('../package-lock.json');
  for (const name of ['electron','electron-builder','sharp']) {
    let installed;
    try { installed = JSON.parse(fs.readFileSync(path.join(root,'node_modules',name,'package.json'),'utf8')).version; }
    catch { /* The locked installation is required for a reproducible release. */ }
    if (installed !== lock.packages[`node_modules/${name}`]?.version) throw new Error(`Install the exact locked ${name} dependency before release (npm ci).`);
  }
  return identity;
}
function verifyDeveloperId(file, identity, hardenedRuntime = false) {
  run('/usr/bin/codesign', ['--verify', '--strict', ...(hardenedRuntime ? ['--deep'] : []), file]);
  // codesign writes verbose signature details to stderr; keep identities out of logs.
  const info = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', file], { encoding: 'utf8' });
  const authority = info.stderr?.split('\n').find(line => line.startsWith('Authority='));
  if (info.status !== 0 || authority !== `Authority=${identity}` || (hardenedRuntime && !/flags=.*runtime/.test(info.stderr))) {
    throw new Error('Expected Developer ID signature or hardened runtime proof is missing.');
  }
}
function verifyApp(bundle, identity) {
  verifyDeveloperId(bundle, identity, true);
  run('/usr/bin/xcrun', ['stapler', 'validate', bundle]);
  run('/usr/sbin/spctl', ['--assess', '--type', 'execute', bundle]);
}
async function main() {
  const identity = preflight();
  if (process.argv.includes('--preflight')) {
    console.log('Release signing prerequisites found. Credentials and notarization service have not been exercised.');
    return;
  }
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  const output = fs.mkdtempSync(path.join(root, 'dist', 'developer-id-'));
  console.log(`Building Developer ID release in ${output}`);
  // Use typed options. An ambiguous CLI boolean must never silently disable notarization.
  const { build, Platform, Arch } = require('electron-builder');
  const base = require('../package.json').build;
  // electron-builder v26 chooses the Developer ID certificate type itself and
  // explicitly rejects certificate-type prefixes in its identity qualifier.
  const qualifier = identity.slice('Developer ID Application: '.length);
  await build({ projectDir: root, targets: Platform.MAC.createTarget('dmg', Arch.arm64, Arch.x64), publish: 'never',
    config: { ...base, forceCodeSigning: true, mac: { ...base.mac, identity: qualifier, type: 'distribution', notarize: true },
      dmg: { sign: true }, directories: { ...base.directories, output } } });
  const names = fs.readdirSync(output);
  const apps = names.flatMap(name => {
    const directory = path.join(output, name);
    if (!fs.statSync(directory).isDirectory() || !name.startsWith('mac')) return [];
    return fs.readdirSync(directory).filter(file => file.endsWith('.app')).map(file => path.join(directory, file));
  });
  const images = names.filter(name => name.endsWith('.dmg')).map(name => path.join(output, name));
  if (apps.length !== 2 || images.length !== 2) throw new Error('Expected both arm64 and x64 apps and disk images.');
  for (const bundle of apps) verifyApp(bundle, identity);
  const profile = ['--keychain-profile', process.env.APPLE_KEYCHAIN_PROFILE];
  if (process.env.APPLE_KEYCHAIN) profile.push('--keychain', process.env.APPLE_KEYCHAIN);
  for (const image of images) {
    verifyDeveloperId(image, identity);
    const result = JSON.parse(run('/usr/bin/xcrun', ['notarytool', 'submit', image, ...profile, '--wait', '--output-format', 'json']));
    if (result.status !== 'Accepted') throw new Error('Apple did not accept the signed disk image.');
    run('/usr/bin/xcrun', ['stapler', 'staple', image]);
    run('/usr/bin/xcrun', ['stapler', 'validate', image]);
    run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', image]);
  }
  console.log('Both architectures passed Developer ID, notarization, stapling and Gatekeeper assessment.');
}
main().catch(error => {
  console.error(error.status !== undefined ? 'Release verification failed at an external signing or packaging command.' : error.message);
  process.exitCode = 1;
});
