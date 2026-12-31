/** Actual packaged, local-source bark/leaf macro and matched relighting proof. */
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const sharp = require('sharp');
const { createHash } = require('node:crypto');
const [executable, fixture, output, shots] = process.argv.slice(2);
if (!executable || !fixture || !output || !shots) throw new Error('Provide packaged executable, exact local V4 GLB, output and screenshot directories.');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function difference(a, b) {
  const dimensions = await Promise.all([a,b].map(bytes => sharp(bytes).metadata()));
  const width = Math.min(...dimensions.map(image => image.width));
  const height = Math.min(...dimensions.map(image => image.height));
  assert.ok(dimensions.every(image => image.width - width <= 2 && image.height - height <= 2), 'Comparison panes differ in size');
  const images = await Promise.all([a,b].map((bytes,index) => sharp(bytes).extract({
    left: Math.floor((dimensions[index].width - width) / 2), top: Math.floor((dimensions[index].height - height) / 2), width, height
  }).removeAlpha().raw().toBuffer({ resolveWithObject: true })));
  const [{data: first, info}, {data: second, info: other}] = images;
  assert.deepEqual(info, other);
  let changed = 0, maximum = 0;
  const sums = [0,0,0];
  for (let i = 0; i < first.length; i += 3) {
    const delta = [0,1,2].map(channel => second[i+channel] - first[i+channel]);
    const peak = Math.max(...delta.map(Math.abs));
    if (peak > 3) changed++;
    maximum = Math.max(maximum, peak);
    for (let j = 0; j < 3; j++) sums[j] += delta[j];
  }
  return { width: info.width, height: info.height, changedPixelsAbove3: changed, maxChannelDelta: maximum,
    meanSignedRGB: sums.map(sum => sum / (info.width * info.height)) };
}

(async () => {
  const source = await fs.realpath(fixture);
  const root = await fs.mkdtemp(path.join(await fs.realpath(output), 'ui-workflow-maple-role-optics-'));
  const assetBytes = await fs.readFile(source);
  assert.ok(['d44e031434915d8a41f90164546e40a0c9bf57649169d76df96b13a1d14b0c5d','6372279e7d3f6648d3a77fc5ba5c4575ed04fb0a1a9d875236b04950cc336028'].includes(digest(assetBytes)));
  for (const dir of ['userData','documents','exports','library']) await fs.mkdir(path.join(root,dir));
  await fs.mkdir(shots, { recursive: true });
  const app = await _electron.launch({ executablePath: executable, args: [], env: { ...process.env, NODE_ENV: 'test', ISCAPE_PLANT_E2E_ROOT: root }, timeout: 60000 });
  const result = { root, sourceSha256: digest(assetBytes), frames: {}, errors: [] };
  try {
    const page = await app.firstWindow();
    page.on('pageerror', error => result.errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error' && /Shader Error|VALIDATE_STATUS/.test(message.text())) result.errors.push(message.text()); });
    result.package = await app.evaluate(({app,dialog}, params) => {
      assertIsolation();
      function assertIsolation() { if (!app.isPackaged || app.getPath('userData') !== params.root + '/userData') throw new Error('Packaged profile isolation failed'); }
      dialog.showOpenDialog = async (_window, options) => ({ canceled: false, filePaths: [options.title === 'Import plant assets' ? params.source : params.root + '/exports'] });
      return app.getAppPath();
    }, { root, source });
    const material = id => page.locator('#material-' + id);
    const imported = await page.evaluate(() => window.gen3d.plantImport({ name: 'Verified maple V4 optical source' }));
    assert.ok(imported[0]?.asset, JSON.stringify(imported));
    const asset = imported[0].asset;
    await page.locator('[data-tab="material"]').click();
    await material('asset').selectOption(asset.assetId);
    await material('split:enabled').waitFor({ timeout: 60000 });
    await material('split').click();
    await material('map-status').filter({ hasText: 'Candidate created' }).waitFor({ timeout: 90000 });
    await material('status').filter({ hasText: 'separate inferred normal and roughness maps' }).waitFor();
    const updated = (await page.evaluate(() => window.gen3d.plantList())).find(item => item.assetId === asset.assetId);
    const candidate = updated.versions.at(-1);
    assert.equal(candidate.recipe, 'material-split');
    assert.equal(candidate.parentSha256, result.sourceSha256);
    assert.equal(candidate.evidence.barkTriangles, 10335);
    assert.equal(candidate.evidence.leafTriangles, 5568);
    assert.equal(candidate.evidence.measuredPhysicalProperties, false);
    assert.equal(updated.acceptedVersionId, asset.originalVersionId);
    result.candidate = candidate;
    const candidatePath = path.join(root,'role-candidate.glb');
    await fs.copyFile(path.join(root,'userData','plant-enhancement',asset.assetId,candidate.fileName), candidatePath, require('node:fs').constants.COPYFILE_EXCL);
    assert.equal(digest(await fs.readFile(candidatePath)), candidate.sha256);
    result.candidatePath = candidatePath;
    await material('macro-view:enabled').waitFor();
    const capture = async name => {
      await page.mouse.move(2,2);
      const frames = [];
      for (const side of ['before','after']) {
        const target = path.join(shots,`${name}-${side}.png`);
        const image = await material(side).locator('canvas').screenshot({ path: target });
        frames.push(image);
      }
      result.frames[name] = { beforeSha256: digest(frames[0]), afterSha256: digest(frames[1]), delta: await difference(...frames) };
      return frames;
    };
    await capture('whole-source-and-role-candidate');
    for (const role of ['bark','leaf']) {
      await material('macro-view').selectOption(role);
      const metadata = await material('macro-note').evaluate(element => ({ ...element.dataset, text: element.textContent }));
      assert.equal(metadata.role, role); assert.ok(Number(metadata.extent) > 0 && Number(metadata.extent) < .18);
      assert.equal(Number(metadata.targetAlpha), 1);
      result.frames[`${role}-anchor`] = metadata;
      for (const mode of ['front','raking','back']) {
        await material('macro-relight').selectOption(mode);
        const name = `${role}-${mode}`;
        await capture(name);
      }
      assert.ok(result.frames[`${role}-raking`].delta.changedPixelsAbove3 > 20, `${role}: role-specific response missing`);
    }
    const baseline = await capture('leaf-back-transmission-off');
    await material('leaf-light:enabled').check();
    const scatter = await capture('leaf-back-transmission-on');
    result.previewTransmission = await difference(baseline[1], scatter[1]);
    // Optical evidence records the actual desktop result and requires a visible
    // response. Scientific material measurements and native playback stay held.
    assert.ok(result.previewTransmission.changedPixelsAbove3 > 20, 'No visible leaf transmission response');
    assert.deepEqual(result.errors, []);
    result.complete = true;
    console.log(JSON.stringify(result));
  } finally {
    await fs.writeFile(path.join(root,'role-optics-receipt.json'), JSON.stringify(result,null,2));
    await app.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
