/** Exercise the actual packaged Settings UI with a fresh home and Finder-like PATH. */
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const {setTimeout: delay} = require('node:timers/promises');

// Poll text in the Node harness. Playwright's waitForFunction internally uses
// eval for repeated polls, which correctly fails under the app's strict CSP.
async function waitForStatus(locator, expected) {
  const deadline = Date.now() + 10000;
  do {
    if ((await locator.textContent({timeout:1000})).includes(expected)) return;
    await delay(120);
  } while (Date.now() < deadline);
  throw new Error(`Local engine status did not contain: ${expected}`);
}

(async () => {
  if (process.argv.length !== 5) throw new Error('Pass the packaged executable, isolated output directory, and approved screenshot directory.');
  const executable = await fs.realpath(process.argv[2]);
  const result = await fs.mkdtemp(path.join(await fs.realpath(process.argv[3]), 'ui-workflow-clean-'));
  const shots = await fs.realpath(process.argv[4]);
  const home = path.join(result, 'home');
  const profile = path.join(result, 'userData');
  await Promise.all([home, profile, path.join(result,'documents')].map(directory => fs.mkdir(directory)));
  const env = { HOME: home, TMPDIR: result, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', NODE_ENV: 'test', ISCAPE_PLANT_E2E_ROOT: result };
  // macOS still has its installed system-wide tools; this is deliberately a clean
  // application profile and home, not a clean operating-system certification.
  // Electron itself uses OS crypt for Chromium cookies; its upstream macOS test
  // runner uses this switch to avoid opening host Keychain permission dialogs.
  const app = await _electron.launch({executablePath: executable, args: [`--user-data-dir=${profile}`, '--use-mock-keychain'], env, timeout: 60000});
  const receipt = { scope: 'fresh home and profile, reduced PATH, existing macOS, test-only Chromium mock keychain', profile, home, errors: [] };
  try {
    const page = await app.firstWindow();
    page.on('pageerror', error => receipt.errors.push(error.message));
    const identity = await app.evaluate(({app}) => ({packaged: app.isPackaged, appPath: app.getAppPath(), profile: app.getPath('userData'), home: process.env.HOME, path: process.env.PATH}));
    assert.equal(identity.packaged, true);
    assert.equal(identity.profile, profile);
    assert.equal(identity.home, home);
    assert.equal(identity.path, env.PATH);
    receipt.asarSha256 = crypto.createHash('sha256').update(await fs.readFile(identity.appPath)).digest('hex');
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 860));
    await page.locator('.tab[data-tab="settings"]').click();
    const keyStatus = await page.evaluate(() => window.gen3d.getKeyStatus());
    assert.equal(keyStatus.encryptionAvailable,null);
    assert.ok(keyStatus.keys.every(key => !key.set));
    receipt.keyStatus = keyStatus;
    assert.equal(await fs.access(path.join(profile,'keys.enc')).then(()=>true,()=>false),false);
    const status = page.locator('#plant-engine-status');
    await status.waitFor();
    await waitForStatus(status,'SwinIR detail: setup needed');
    await page.locator('summary').filter({hasText: 'Local engine setup'}).click();
    receipt.status = await status.textContent();
    for (const name of ['FLUX.2 Klein 4B','BiRefNet','Image Python','SwinIR detail','MLX photo fit']) assert.ok(receipt.status.includes(`${name}: setup needed`), name);
    assert.ok(receipt.status.includes('WebP encoder:'));
    receipt.runtimeRoot = await page.locator('#plant-runtime-location').textContent();
    assert.equal(receipt.runtimeRoot, path.join(home,'Library','Application Support','3D Model Creator','Runtimes'));
    await page.screenshot({path: path.join(shots, 'clean-install-settings.png')});
    // Add a path-presence-only fixture inside our isolated home. The refresh must
    // discover a genuinely changed state; no real engine/model is executed.
    const fakeMflux = path.join(receipt.runtimeRoot,'mflux');
    await fs.mkdir(path.join(fakeMflux,'.venv','bin'),{recursive:true});
    await fs.mkdir(path.join(fakeMflux,'weights','flux2-klein-4b-q4'),{recursive:true});
    for (const name of ['python','mflux-generate-flux2-edit']) {
      await fs.writeFile(path.join(fakeMflux,'.venv','bin',name),'#!/bin/sh\nexit 1\n',{mode:0o700});
    }
    await page.locator('#plant-engine-refresh').click();
    await waitForStatus(status,'FLUX.2 Klein 4B: configured');
    receipt.refreshedStatus = await status.textContent();
    assert.ok(receipt.refreshedStatus.includes('SwinIR detail: setup needed'));
    assert.equal(await fs.access(path.join(profile,'keys.enc')).then(()=>true,()=>false),false);
    assert.deepEqual(receipt.errors, []);
    console.log('Verified isolated packaged launch and missing-runtime diagnostics.');
  } finally {
    await app.close();
    await fs.writeFile(path.join(result,'receipt.json'),JSON.stringify(receipt,null,2));
  }
})().catch(error=>{ console.error(error); process.exitCode=1; });
