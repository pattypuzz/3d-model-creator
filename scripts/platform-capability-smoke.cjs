/** Read-only development installation and native worker prerequisite probe. */
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');
const lock = require('../package-lock.json');

async function executable(file) {
  try {
    await fs.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function lockedDependency(name) {
  const expected = manifest.devDependencies[name];
  const locked = lock.packages[`node_modules/${name}`]?.version ?? null;
  let installed = null;
  try {
    installed = JSON.parse(await fs.readFile(path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
  } catch { /* A checkout without its installed dependencies must fail this check. */ }
  return { expected, locked, installed, matches: expected === locked && locked === installed };
}

async function electronRuntime() {
  // Read the installed binary marker directly. Requiring the Electron npm package can
  // initiate a lazy binary download; this probe must work without network access.
  const electronDirectory = path.join(root, 'node_modules', 'electron');
  let binary;
  try {
    const relative = (await fs.readFile(path.join(electronDirectory, 'path.txt'), 'utf8')).trim();
    binary = path.join(electronDirectory, 'dist', relative);
    if (!relative || !await executable(binary)) return { status: 'binary-unavailable' };
  } catch {
    return { status: 'binary-unavailable' };
  }
  try {
    const { stdout } = await execute(binary, ['-p', 'JSON.stringify({electron:process.versions.electron,chrome:process.versions.chrome,node:process.versions.node})'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 10000, maxBuffer: 32768,
    });
    return { status: 'verified', ...JSON.parse(stdout) };
  } catch (error) {
    return { status: 'probe-failed', code: error.code ?? 'unknown' };
  }
}

async function developerId() {
  if (process.platform !== 'darwin') return { status: 'not-applicable' };
  try {
    const { stdout } = await execute('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], {
      timeout: 10000, maxBuffer: 128 * 1024,
    });
    const total = stdout.match(/(\d+) valid identities found/);
    if (!total) return { status: 'indeterminate' };
    const developerIdApplications = stdout.split('\n').filter(line => line.includes('Developer ID Application:')).length;
    // Report counts only. Identity names, hashes, signing credentials and Keychain
    // contents are never returned or printed.
    return { status: 'queried-current-keychain', validIdentities: Number(total[1]), developerIdApplications };
  } catch (error) {
    return { status: 'probe-failed', code: error.code ?? 'unknown' };
  }
}

async function swiftCompiler() {
  if (process.platform !== 'darwin') return false;
  try {
    const { stdout } = await execute('/usr/bin/xcrun', ['--find', 'swiftc'], { timeout: 10000, maxBuffer: 32768 });
    return executable(stdout.trim());
  } catch {
    return false;
  }
}

async function main() {
  const { capabilities } = require('../lib/plantAi');
  const { GrowthPhotoFit } = require('../lib/growthPhotoFit');
  const { PhotoCapture } = require('../lib/photoCapture');
  // These constructors only retain a path. The capability methods probe prerequisites
  // without creating a workspace, loading a model or invoking a reconstruction.
  const unusedRoot = path.join(os.tmpdir(), 'creator-capability-smoke-unused');
  const toolPaths = ['/usr/bin/usdchecker', '/usr/bin/usdcat', '/usr/bin/usdzip', '/usr/bin/usdrecord', '/usr/bin/sips', '/usr/bin/python3'];
  const [electron, builder, playwright, runtime, localWorkers, growthFit, objectCapture, signing, swift, ...toolAccess] = await Promise.all([
    lockedDependency('electron'), lockedDependency('electron-builder'), lockedDependency('playwright-core'),
    electronRuntime(), capabilities(), new GrowthPhotoFit(unusedRoot).capabilities(),
    new PhotoCapture(unusedRoot).capabilities(), developerId(), swiftCompiler(), ...toolPaths.map(executable),
  ]);
  const installationVerified = electron.matches && builder.matches && playwright.matches && runtime.status === 'verified' && runtime.electron === electron.expected;
  const nativeTools = Object.fromEntries(toolPaths.map((file, index) => [path.basename(file), toolAccess[index]]));
  const receipt = {
    host: { platform: process.platform, architecture: process.arch, osRelease: os.release() },
    installationVerified,
    dependencies: { electron, builder, playwright },
    runtime,
    configuredMacTargets: manifest.build.mac.target,
    nativeWorkerPrerequisites: { ...localWorkers, growthFit, objectCapture, swiftCompiler: swift, nativeTools },
    signing,
    scope: 'Dependency versions and prerequisite presence only. No worker execution, app UI, Keychain encryption, signing, notarization or cross-platform release certification.',
  };
  console.log(JSON.stringify(receipt, null, 2));
  if (!installationVerified) process.exitCode = 1;
}

main().catch(error => {
  console.error(`Capability probe could not complete (${error.code ?? error.name}).`);
  process.exitCode = 1;
});
