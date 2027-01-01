/** End-to-end QA of the signed packaged Model Editor. Only the native picker is replaced. */
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const THREE = require('three');

const [executable, output, realGlb, shotDirectory] = process.argv.slice(2);
if (!executable || !output) throw new Error('Usage: node scripts/morphiv-packaged-qa.cjs EXECUTABLE OUTDIR [REAL_GLB] [SHOT_DIRECTORY]');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const close = (a, b, tolerance = 0.0001) => assert.ok(Math.abs(a - b) <= tolerance, `${a} != ${b}`);
const vector = (actual, expected) => expected.forEach((value, index) => close(actual[index], value));

async function makeBoulder(file, io, Document, secondary = false) {
  const geo = new THREE.SphereGeometry(1, 32, 24);
  geo.scale(secondary ? 0.8 : 0.65, secondary ? 0.45 : 0.8, 0.5);
  geo.translate(0, secondary ? 0.45 : 0.8, 0);
  const document = new Document();
  const buffer = document.createBuffer();
  const access = (type, array) => document.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const material = document.createMaterial('Weathered limestone').setBaseColorFactor([0.48, 0.44, 0.37, 1]).setRoughnessFactor(0.8);
  const primitive = document.createPrimitive().setMaterial(material)
    .setAttribute('POSITION', access('VEC3', geo.attributes.position.array))
    .setAttribute('NORMAL', access('VEC3', geo.attributes.normal.array))
    .setAttribute('TEXCOORD_0', access('VEC2', geo.attributes.uv.array))
    .setIndices(access('SCALAR', geo.index.array));
  const mesh = document.createMesh('Limestone mesh').addPrimitive(primitive);
  const scene = document.createScene('Boulder').addChild(document.createNode('Stone surface').setMesh(mesh));
  document.getRoot().setDefaultScene(scene);
  await fs.writeFile(file, Buffer.from(await io.writeBinary(document)));
}

(async () => {
  const { Document, NodeIO } = await import('@gltf-transform/core');
  const { ALL_EXTENSIONS } = await import('@gltf-transform/extensions');
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const root = await fs.mkdtemp(path.join(await fs.realpath(output), 'ui-workflow-morphiv-'));
  const profile = path.join(root, 'userData');
  const exports = path.join(root, 'exports');
  const shots = shotDirectory || path.join(process.env.HOME, 'Developer', '_shots', path.basename(root));
  for (const directory of [profile, path.join(root, 'documents'), exports, shots]) await fs.mkdir(directory, { recursive: true });
  const stoneFile = path.join(root, 'limestone-boulder.glb');
  await makeBoulder(stoneFile, io, Document);
  const secondStoneFile = path.join(root, 'second-limestone.glb');
  await makeBoulder(secondStoneFile, io, Document, true);
  const sourceBytes = await fs.readFile(stoneFile);
  const realFile = realGlb ? await fs.realpath(realGlb) : null;
  const receipt = { root, shots, steps: [], exports: {}, errors: [], generation: 'Live paid generation not invoked.' };
  const record = (name, evidence = {}) => {
    receipt.steps.push({ name, ...evidence });
    console.log('PASS', name, JSON.stringify(evidence));
  };

  receipt.signature = execFileSync('/usr/bin/codesign', ['--verify', '--strict', executable], { encoding: 'utf8' }).trim() || 'verified';
  const app = await _electron.launch({
    executablePath: executable, args: [`--user-data-dir=${profile}`],
    env: { ...process.env, NODE_ENV: 'test', ISCAPE_PLANT_E2E_ROOT: root }, timeout: 60000,
  });
  let page;
  try {
    page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    page.on('pageerror', error => receipt.errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') receipt.errors.push(message.text()); });
    const identity = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, profile: app.getPath('userData'), package: app.getAppPath() }));
    assert.equal(identity.packaged, true);
    assert.equal(identity.profile, profile);
    identity.asarSHA256 = sha(await fs.readFile(identity.package));
    record('signed package isolated', identity);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 860));

    const loc = name => page.locator('#me-' + name);
    const click = name => loc(name).click();
    const tab = name => page.locator(`[data-tab="${name}"]`).click();
    const tool = name => page.locator(`[data-me-tool="${name}"]`).click();
    const outputButton = name => page.locator(`[data-me-output="${name}"]`).click();
    const shot = name => page.screenshot({ path: path.join(shots, name + '.png') });
    const objects = () => page.locator('#me-objects [data-me-object]');
    // Poll using the host process to preserve the packaged renderer CSP.
    async function poll(predicate, timeout = 30000, description = 'condition') {
      const deadline = Date.now() + timeout;
      do {
        const result = await predicate();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 150));
      } while (Date.now() < deadline);
      throw new Error('Timed out waiting for ' + description);
    }
    const waitStatus = async (success, timeout = 120000, allowError = false) => {
      const message = await poll(async () => {
        const { text, isError } = await loc('status').evaluate(node => ({
          text: node.innerText, isError: node.classList.contains('me-error'),
        }));
        return success.test(text) || (!allowError && isError) ? text : false;
      }, timeout, String(success));
      assert.match(message, success, message);
      await poll(() => loc('import').isEnabled(), 30000, 'editor ready');
      return message;
    };
    async function pick(file) {
      await app.evaluate(({ dialog }, chosen) => {
        dialog.showOpenDialog = async () => ({ canceled: !chosen, filePaths: chosen ? [chosen] : [] });
      }, file);
    }
    async function current() {
      const id = await loc('project-list').inputValue();
      assert.ok(id, 'No current project ID');
      const directory = path.join(profile, 'morphiv-workspace', id);
      const head = await readJson(path.join(directory, 'head.json'));
      const doc = await readJson(path.join(directory, 'revisions', head.history[head.cursor] + '.json'));
      assert.equal(doc.revision, head.history[head.cursor]);
      return { doc, head, directory };
    }
    async function currentPreview() {
      const { doc } = await current();
      return page.evaluate(async id => {
        const { preview } = await window.gen3d.morphivOpen(id);
        return { components: preview.components, bounds: preview.bounds };
      }, doc.id);
    }
    async function assertFullyFramed(label) {
      const uri = await page.locator('#me-render canvas').evaluate(canvas => canvas.toDataURL('image/png'));
      const { data, info } = await require('sharp')(Buffer.from(uri.split(',')[1], 'base64'))
        .removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const background = Array.from(data.subarray(0, info.channels));
      let minX = info.width, minY = info.height, maxX = -1, maxY = -1, occupied = 0;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          const offset = (y * info.width + x) * info.channels;
          if (background.every((base, channel) => Math.abs(base - data[offset + channel]) <= 6)) continue;
          minX = Math.min(minX, x); minY = Math.min(minY, y);
          maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
          occupied++;
        }
      }
      assert.ok(occupied > info.width * info.height * 0.01, 'No meaningful model rendered');
      const margin = Math.min(minX, minY, info.width - 1 - maxX, info.height - 1 - maxY);
      assert.ok(margin >= 2, `${label} clips geometry in the actual rendered framebuffer`);
      record(label + ' fully framed', { width: info.width, height: info.height, minX, minY, maxX, maxY, occupied, margin });
    }
    async function currentGeometry(meshId) {
      const { doc } = await current();
      const preview = await page.evaluate(async id => Array.from((await window.gen3d.morphivOpen(id)).preview.bytes), doc.id);
      const bytes = new Uint8Array(preview);
      const gltf = await io.readBinary(bytes);
      const mesh = gltf.getRoot().listNodes().find(node => node.getExtras().morphivComponentId === meshId).getMesh();
      return Array.from(mesh.listPrimitives()[0].getAttribute('POSITION').getArray());
    }
    async function importFile(file) {
      await pick(file);
      await click('import');
      await waitStatus(/Imported object added/);
      return current();
    }
    async function edit(button, kind, target) {
      const before = await current();
      await click(button);
      await waitStatus(/Edit applied/);
      const after = await current();
      assert.notEqual(after.doc.revision, before.doc.revision);
      assert.equal(after.head.cursor, before.head.cursor + 1);
      const operation = after.doc.operations.at(-1);
      assert.equal(operation.kind, kind);
      if (target) assert.equal(operation.target, target);
      record(kind, { revision: after.doc.revision, target: operation.target || operation.targets });
      return { ...after, operation };
    }
    async function fill(name, value) { await loc(name).fill(String(value)); }
    async function openDetails(summary) {
      const handle = page.locator('#view-morphiv summary').filter({ hasText: summary });
      if (!(await handle.evaluate(node => node.parentElement.open))) await handle.click();
    }
    async function exportFormat(format, expectedRevision, timeout = 120000) {
      await pick(exports);
      await outputButton(format);
      const beforeSave = await page.locator('#me-render canvas').boundingBox();
      await click('save');
      const text = await waitStatus(/^Saved /, timeout);
      const afterSave = await page.locator('#me-render canvas').boundingBox();
      close(afterSave.width, beforeSave.width, 1);
      close(afterSave.height, beforeSave.height, 1);
      const savedStatus = await loc('status').evaluate(node => ({
        title: node.title, text: node.innerText, ellipsis: getComputedStyle(node).textOverflow,
        whitespace: getComputedStyle(node).whiteSpace,
      }));
      assert.equal(savedStatus.title, text);
      assert.equal(savedStatus.ellipsis, 'ellipsis');
      assert.equal(savedStatus.whitespace, 'nowrap');
      const file = text.slice('Saved '.length);
      assert.ok(file.startsWith(exports + path.sep), file);
      if (format === 'master') return file;
      const metadata = await readJson(path.join(path.dirname(file), 'receipt.json'));
      assert.equal(metadata.semanticRevision, expectedRevision);
      assert.equal(metadata.format, format);
      assert.equal(metadata.output.sha256, sha(await fs.readFile(file)));
      assert.equal(metadata.masterSHA256, sha(await fs.readFile(path.join(path.dirname(file), 'master.glb'))));
      receipt.exports[format] = { file, ...metadata };
      record(format + ' export', { bytes: metadata.output.bytes, sha256: metadata.output.sha256 });
      return file;
    }
    async function layout() {
      const info = await page.evaluate(() => {
        const rect = node => { const { x, y, width, height, right, bottom } = node.getBoundingClientRect(); return { x, y, width, height, right, bottom }; };
        const cards = [...document.querySelectorAll('.me-columns > *')].map(rect);
        const toolbar = [...document.querySelectorAll('.me-toolbar button')].map(rect);
        const outputs = [...document.querySelectorAll('.me-outputs button')].map(rect);
        const navigation = [...document.querySelectorAll('.tabs [data-tab]')].map(button => ({
          name: button.textContent, ...rect(button),
        }));
        const tabs = document.querySelector('.tabs');
        return { width: innerWidth, height: innerHeight, cards, toolbar, outputs, navigation,
          navigationScrollWidth: tabs.scrollWidth, navigationClientWidth: tabs.clientWidth };
      });
      assert.ok(info.cards[1].width > 300);
      for (const row of [info.cards, info.toolbar, info.outputs]) {
        for (let i = 0; i < row.length; i++) {
          assert.ok(row[i].x >= -1 && row[i].right <= info.width + 1, 'Horizontal overflow');
          if (i) assert.ok(row[i - 1].right <= row[i].x + 1, 'Controls overlap');
        }
      }
      assert.equal(info.navigation.length, 10);
      assert.ok(info.navigationScrollWidth <= info.navigationClientWidth + 1, 'Navigation requires horizontal scrolling');
      for (const button of info.navigation) {
        assert.ok(button.width > 25 && button.height > 20, 'Navigation button hidden or collapsed');
        assert.ok(button.x >= 0 && button.y >= 0 && button.right <= info.width + 1 && button.bottom <= info.height + 1, 'Navigation button outside viewport: ' + button.name);
      }
      for (let i = 0; i < info.navigation.length; i++) {
        for (let j = i + 1; j < info.navigation.length; j++) {
          const a = info.navigation[i], b = info.navigation[j];
          assert.ok(a.right <= b.x + 1 || b.right <= a.x + 1 || a.bottom <= b.y + 1 || b.bottom <= a.y + 1,
            'Navigation buttons overlap: ' + a.name + ' / ' + b.name);
        }
      }
      return info;
    }
    async function hoverHelp() {
      await loc('height').hover();
      const tip = page.locator('#morphiv-tooltip');
      await tip.waitFor({ state: 'visible' });
      assert.match(await tip.innerText(), /Change height[\s\S]*Press Return/);
      assert.equal(await loc('height').getAttribute('aria-describedby'), 'morphiv-tooltip');
      const bounds = await tip.boundingBox();
      const control = await loc('height').boundingBox();
      const { width, height } = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height);
      assert.ok(bounds.x + bounds.width <= control.x || control.x + control.width <= bounds.x || bounds.y + bounds.height <= control.y || control.y + control.height <= bounds.y, 'Help overlaps its target');
      await shot('model-editor-hover');
      await loc('height').focus();
      await tip.waitFor({ state: 'visible' });
      const focusStyle = await loc('height').evaluate(input => {
        const unit = [...input.parentElement.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim() === 'm');
        const range = document.createRange();
        range.selectNodeContents(unit);
        return {
          gap: range.getBoundingClientRect().x - input.getBoundingClientRect().right,
          inputOutline: getComputedStyle(input).outlineWidth,
          wrapperShadow: getComputedStyle(input.closest('.me-height')).boxShadow,
        };
      });
      assert.ok(focusStyle.gap >= 2, 'Height unit overlaps numeric input');
      assert.equal(focusStyle.inputOutline, '0px');
      assert.notEqual(focusStyle.wrapperShadow, 'none');
      record('height unit has separate space and keyboard focus uses wrapper', focusStyle);
      await page.keyboard.press('Escape');
      await tip.waitFor({ state: 'hidden' });
      record('hover, keyboard help, accessibility and dismissal');
    }

    await tab('morphiv');
    await loc('import').waitFor();
    await click('generate'); // Empty prompt validation is local and costs nothing.
    await waitStatus(/Describe the object you want/);
    await shot('model-editor-empty');
    await assert.rejects(fs.access(path.join(profile, 'keys.enc')), { code: 'ENOENT' });
    await fill('prompt', 'A small limestone boulder');
    await click('generate');
    const noKeyStatus = await waitStatus(/Save your fal\.ai key in Settings/);
    assert.doesNotMatch(noKeyStatus, /Error invoking remote method/);
    const noKeyProjects = await page.evaluate(() => window.gen3d.morphivList());
    for (const project of noKeyProjects) {
      const saved = await page.evaluate(id => window.gen3d.morphivOpen(id), project.id);
      assert.equal(saved.document.sources.length, 0);
      assert.equal(saved.preview.bytes, null);
    }
    assert.equal(await objects().count(), 0);
    assert.ok(await loc('empty').isVisible());
    await assert.rejects(fs.access(path.join(profile, 'morphiv-generated')), { code: 'ENOENT' });
    receipt.generation = 'Empty-prompt and isolated no-key guards passed; no charged generation or geometry.';
    record('missing provider key prevents generation and explains Settings');
    await shot('model-editor-no-key');
    await fill('prompt', '');
    await openDetails('Open or start a model');
    await click('new');
    await waitStatus(/New editable model/);
    await pick(null);
    await click('import');
    await waitStatus(/Import canceled/);
    assert.equal((await current()).doc.sources.length, 0);
    record('canceled native picker');
    await page.locator('.me-projects > summary').click();
    const first = await importFile(stoneFile);
    const source = first.doc.sources[0];
    assert.equal(source.sha256, sha(sourceBytes));
    assert.equal(source.provenance.origin, 'local-import');
    const rootId = source.id + ':root';
    const meshId = source.components.find(component => component.mesh).id;
    const materialId = source.materials[0].id;
    assert.equal(await objects().count(), 1);
    await page.locator('#me-render canvas').waitFor();
    assert.equal(await loc('material-caption').innerText(), 'Edit color and surface');
    const removeStyle = await loc('remove-object').evaluate(button => ({
      tag: button.tagName, background: getComputedStyle(button).backgroundColor,
      borderWidth: parseFloat(getComputedStyle(button).borderTopWidth),
      height: button.getBoundingClientRect().height,
    }));
    assert.equal(removeStyle.tag, 'BUTTON');
    assert.notEqual(removeStyle.background, 'rgba(0, 0, 0, 0)');
    assert.ok(removeStyle.borderWidth >= 1 && removeStyle.height >= 32);
    record('remove action has visible button affordance', removeStyle);
    record('native GLB import', { revision: first.doc.revision, source: source.sha256, components: source.components.length });
    await shot('model-editor-boulder');

    await fill('height', 2.4);
    await loc('height').press('Enter');
    await waitStatus(/Edit applied/);
    const heightState = await current();
    assert.equal(heightState.doc.operations.at(-1).kind, 'set-height');
    close(Number(await loc('height').inputValue()), 2.4);
    record('real-world height', { meters: 2.4, revision: heightState.doc.revision });
    await assertFullyFramed('height edit');
    await shot('model-editor-height');
    await tool('translate');
    assert.equal(await loc('selection').isVisible(), false, 'Selection tag must not cover move gizmo');
    await fill('x', 0.25);
    await fill('y', 0);
    await fill('z', -0.1);
    vector((await edit('transform', 'set-transform', rootId)).operation.translation, [0.25, 0, -0.1]);
    await tool('rotate');
    assert.equal(await loc('selection').isVisible(), false, 'Selection tag must not cover rotation gizmo');
    await fill('x', 0);
    await fill('y', 20);
    await fill('z', 0);
    await edit('transform', 'set-transform', rootId);
    await tool('scale');
    assert.equal(await loc('selection').isVisible(), false, 'Selection tag must not cover scale gizmo');
    await fill('x', 1.7);
    await fill('y', 1.7);
    await fill('z', 1.7);
    vector((await edit('transform', 'set-transform', rootId)).operation.scale, [1.7, 1.7, 1.7]);
    await assertFullyFramed('scale edit');
    await shot('model-editor-transform');

    await tool('select');
    assert.equal(await loc('selection').isVisible(), true);
    record('selection tag stays clear of transform gizmos');
    await click('parts-toggle');
    await loc('parts').selectOption(meshId);
    assert.equal(await loc('inspect-name').innerText(), 'Stone surface');
    await click('curve-open');
    const preBend = await currentGeometry(meshId);
    await fill('bend', 0.15);
    await edit('apply-bend', 'bend', meshId);
    const afterBend = await currentGeometry(meshId);
    assert.notDeepEqual(afterBend, preBend, 'Bend must change actual mesh vertex positions');
    await shot('model-editor-bent-surface');
    await click('material-toggle');
    await loc('materials').selectOption(materialId);
    assert.equal((await loc('color-label').innerText()).trim(), 'Color');
    await fill('color', '#92755a');
    await fill('roughness', 0.35);
    await fill('metallic', 0.2);
    await edit('apply-material', 'material', materialId);

    await openDetails('Object details & advanced');
    await fill('edit-name', 'Limestone scene');
    await loc('edit-kind').selectOption('hardscape');
    await fill('edit-description', 'Procedural boulder for real edit verification.');
    await click('details-save');
    await waitStatus(/Object details saved/);
    assert.equal((await current()).doc.name, 'Limestone scene');
    assert.equal((await current()).doc.kind, 'hardscape');
    await fill('part-name', 'Edited stone');
    await edit('rename', 'rename', meshId);
    await openDetails('Texture coordinates (UVs)');
    await fill('uv-u', 0.25);
    await fill('uv-v', 0.1);
    await fill('uv-su', 2);
    await fill('uv-sv', 1.5);
    await edit('uv-apply', 'uv-transform', meshId);

    await tool('select');
    await click('fit');
    await openDetails('Sculpt');
    const canvas = page.locator('#me-render canvas');
    const rect = await canvas.boundingBox();
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    assert.equal(await loc('parts').inputValue(), meshId, 'Viewport hit did not select the edited mesh');
    await fill('sculpt-radius', 0.6);
    await fill('sculpt-strength', 0.08);
    await edit('sculpt-apply', 'sculpt', meshId);
    assert.notDeepEqual(await currentGeometry(meshId), afterBend, 'Sculpt must change actual mesh vertex positions');
    record('viewport mesh selection and changed vertex positions');
    await shot('model-editor-sculpted');

    await openDetails('AI edit instructions');
    await click('copy-model');
    await poll(async () => /Model description copied|Model description selected/.test(await loc('plan-status').innerText()), 30000, 'model description copy');
    const beforePlan = await current();
    const plan = async (revision, operations) => {
      await fill('ai-plan', JSON.stringify({ expectedRevision: revision, operations }));
      await click('apply-plan');
    };
    const rename = { kind: 'rename', target: meshId, name: 'Plan-edited stone' };
    await plan(beforePlan.doc.revision, [rename, { kind: 'set-height', target: rootId, meters: -1 }]);
    await waitStatus(/Height must be/, 30000, true);
    assert.deepEqual((await current()).head, beforePlan.head);
    await plan('0'.repeat(64), [rename]);
    await waitStatus(/Project changed/, 30000, true);
    assert.deepEqual((await current()).head, beforePlan.head);
    record('AI plan atomic validation and stale revision rejection');
    await plan(beforePlan.doc.revision, [rename, { kind: 'material', target: materialId, roughness: 0.42 }]);
    await waitStatus(/AI edit plan applied/);
    const afterPlan = await current();
    assert.equal(afterPlan.head.cursor, beforePlan.head.cursor + 1);
    assert.equal(afterPlan.doc.operations.length, beforePlan.doc.operations.length + 2);
    await click('undo');
    await waitStatus(/Edit undone/);
    assert.deepEqual((await current()).doc, beforePlan.doc);
    await click('redo');
    await waitStatus(/Edit restored/);
    assert.deepEqual((await current()).doc, afterPlan.doc);
    record('valid multi-operation plan and undo/redo', { revision: afterPlan.doc.revision });
    await shot('model-editor-ai-plan');

    const archived = await exportFormat('master', afterPlan.doc.revision);
    const { loadPrototype, restoreRepresentation } = require('../lib/assetPrototype');
    const manifest = loadPrototype(archived);
    const archiveDocument = JSON.parse(restoreRepresentation(archived, 'semantic').toString());
    assert.deepEqual(archiveDocument, afterPlan.doc);
    assert.equal(manifest.representations.length, 3);
    assert.equal(sha(restoreRepresentation(archived, 'source-' + source.id)), sha(sourceBytes));
    const glbFile = await exportFormat('glb', afterPlan.doc.revision);
    const editedBytes = await fs.readFile(glbFile);
    const archiveMasterBytes = Buffer.from(restoreRepresentation(archived, 'master'));
    const { parseGlb } = require('../lib/plantEnhancement');
    const masterBinary = parseGlb(archiveMasterBytes).remaining;
    const desktopBinary = parseGlb(editedBytes).remaining;
    assert.ok(masterBinary.equals(desktopBinary), 'Desktop derivative altered the master BIN chunk');
    const exported = await io.readBinary(editedBytes);
    const archiveMaster = await io.readBinary(archiveMasterBytes);
    const original = await io.readBinary(sourceBytes);
    const modelNode = exported.getRoot().listNodes().find(node => node.getName() === rename.name);
    assert.ok(modelNode, 'Edited mesh name missing from desktop GLB');
    assert.equal(modelNode.getName(), rename.name);
    const rootMaster = archiveMaster.getRoot().listNodes().find(node => node.getExtras().morphivComponentId === rootId);
    const rootNode = exported.getRoot().listNodes().find(node => node.getName() === rootMaster.getName());
    assert.ok(rootNode, 'Source root missing from desktop GLB');
    vector(rootNode.getTranslation(), [0.25, 0, -0.1]);
    vector(rootNode.getScale(), [1.7, 1.7, 1.7]);
    vector(rootNode.getRotation(), [0, Math.sin(10 * Math.PI / 180), 0, Math.cos(10 * Math.PI / 180)]);
    const mesh = modelNode.getMesh().listPrimitives()[0];
    const initial = original.getRoot().listMeshes()[0].listPrimitives()[0];
    assert.notDeepEqual(mesh.getAttribute('POSITION').getArray(), initial.getAttribute('POSITION').getArray());
    const uv = initial.getAttribute('TEXCOORD_0').getArray();
    const editedUv = mesh.getAttribute('TEXCOORD_0').getArray();
    vector(Array.from(editedUv.slice(0, 2)), [uv[0] * 2 + 0.25, uv[1] * 1.5 + 0.1]);
    close(mesh.getMaterial().getRoughnessFactor(), 0.42);
    close(mesh.getMaterial().getMetallicFactor(), 0.2);
    record('archive source and semantic binding, GLB transforms, geometry, UV and materials', { archive: archived });
    assert.equal(sha(await fs.readFile(path.join(afterPlan.directory, 'sources', source.sha256 + '.glb'))), source.sha256);

    const png = await exportFormat('png', afterPlan.doc.revision);
    const sharp = require('sharp');
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let transparent = 0, occupied = 0;
    for (let i = 3; i < data.length; i += info.channels) { transparent += data[i] === 0; occupied += data[i] > 0; }
    assert.equal(info.width, 1600);
    assert.equal(info.height, 1600);
    assert.ok(transparent > 0 && occupied > 0);
    record('rendered PNG pixels and alpha', { transparent, occupied });

    let nativeAvailable = false;
    try {
      await require('../lib/plantGeometry').localBlender();
      await fs.access('/usr/bin/usdchecker');
      nativeAvailable = true;
    } catch (error) { receipt.exports.usdz = { blocked: error.message }; }
    if (nativeAvailable && process.env.MORPHIV_QA_SKIP_AR !== '1') {
      try {
        await exportFormat('usdz', afterPlan.doc.revision, 330000);
        assert.equal(receipt.exports.usdz.output.evidence.verified, true);
        assert.equal(receipt.exports.usdz.output.evidence.alphaVerified, true);
        assert.equal(receipt.exports.usdz.output.evidence.nativeMaterialAudit.status, 'verified-scalar-bindings');
        assert.equal(receipt.exports.usdz.output.evidence.nativeMaterialAudit.opticalAppearance, 'unverified');
        assert.equal(receipt.exports.usdz.output.evidence.nativeMaterialAudit.devicePlayback, 'unverified');
        record('native scalar material bindings verified', receipt.exports.usdz.output.evidence.nativeMaterialAudit);
      } catch (error) {
        const status = await loc('status').innerText();
        if (!/busy|unverified|unsupported|cannot verify|requires independent review|material.*(changed|differ|lost)|optical/i.test(status)) throw error;
        if (/busy/i.test(status)) {
          assert.match(status, /Mobile AR|USDZ|AR export/i);
          assert.doesNotMatch(status, /growth stages/i);
        }
        receipt.exports.usdz = { blocked: status };
        console.log('AR BLOCKED', status);
      }
    } else if (nativeAvailable) receipt.exports.usdz = { blocked: 'Skipped by MORPHIV_QA_SKIP_AR=1' };

    await openDetails('Open or start a model');
    await click('new');
    await waitStatus(/New editable model/);
    await pick(archived);
    await click('open-archive');
    await waitStatus(/Saved model opened/);
    assert.deepEqual((await current()).doc, afterPlan.doc);
    record('editable archive reopened');
    await outputButton('master');
    await importFile(secondStoneFile);
    const withTwo = await current();
    assert.equal(withTwo.doc.sources.length, 2);
    assert.notEqual(withTwo.doc.sources[0].sha256, withTwo.doc.sources[1].sha256);
    const secondRoot = withTwo.doc.sources[1].id + ':root';
    await tool('translate');
    await fill('x', 2);
    await fill('y', 0);
    await fill('z', 0);
    await edit('transform', 'set-transform', secondRoot);
    assert.equal(await objects().count(), 2);
    const sceneList = await loc('objects').boundingBox();
    const projectDetails = await page.locator('.me-projects').boundingBox();
    assert.ok(sceneList.y + sceneList.height <= projectDetails.y + 1, 'Scene list overlaps open project controls');
    await objects().first().click();
    await objects().nth(1).click({ modifiers: ['Meta'] });
    await edit('group', 'group');
    assert.equal(await page.locator('.me-group-name').count(), 1);
    assert.deepEqual(new Set((await current()).doc.operations.at(-1).targets), new Set([rootId, secondRoot]));
    await click('undo');
    await waitStatus(/Edit undone/);
    assert.equal(await page.locator('.me-group-name').count(), 0);
    await click('redo');
    await waitStatus(/Edit restored/);
    assert.equal(await page.locator('.me-group-name').count(), 1);
    await tool('select');
    await shot('model-editor-grouped');

    const beforeGroupMove = await current();
    const oldGroupPreview = await currentPreview();
    await page.locator('.me-group-row').getByRole('button', { name: 'Move', exact: true }).click();
    assert.equal(await loc('transform-label').innerText(), 'Move group by (m)');
    const groupOffset = [0.15, 0, 0.2];
    await fill('x', groupOffset[0]);
    await fill('y', groupOffset[1]);
    await fill('z', groupOffset[2]);
    await click('transform');
    await waitStatus(/Group moved/);
    const movedGroup = await current();
    const movedGroupPreview = await currentPreview();
    assert.equal(movedGroup.head.cursor, beforeGroupMove.head.cursor + 1);
    assert.equal(movedGroup.doc.operations.length, beforeGroupMove.doc.operations.length + 2);
    for (const target of [rootId, secondRoot]) {
      const originalComponent = oldGroupPreview.components.find(component => component.id === target);
      const movedComponent = movedGroupPreview.components.find(component => component.id === target);
      vector(movedComponent.translation, originalComponent.translation.map((value, index) => value + groupOffset[index]));
    }
    record('atomic group movement', { revision: movedGroup.doc.revision });
    await shot('model-editor-group-moved');

    await page.locator(`[data-me-object="${secondRoot}"]`).click();
    await loc('remove-object').waitFor({ state: 'visible' });
    const beforeRemoval = await current();
    const removedSource = withTwo.doc.sources[1];
    const removed = await edit('remove-object', 'remove-source', secondRoot);
    const { activeSourceIds, getGroups } = require('../lib/morphivSemantic');
    assert.deepEqual(activeSourceIds(removed.doc), [source.id]);
    assert.deepEqual(removed.doc.sources, beforeRemoval.doc.sources);
    assert.deepEqual(getGroups(removed.doc)[0].targets, [rootId]);
    assert.equal(await objects().count(), 1);
    const activePreview = await currentPreview();
    assert.equal(activePreview.components.length, movedGroupPreview.components.length - removedSource.components.length);
    assert.ok(activePreview.components.every(component => !component.id.startsWith(removedSource.id + ':')));
    assert.equal(sha(await fs.readFile(path.join(removed.directory, 'sources', removedSource.sha256 + '.glb'))), removedSource.sha256);
    const removedArchive = await exportFormat('master', removed.doc.revision);
    assert.equal(loadPrototype(removedArchive).representations.length, 4);
    assert.equal(sha(restoreRepresentation(removedArchive, 'source-' + removedSource.id)), removedSource.sha256);
    record('removed group member remains immutably archived; geometry and membership updated', { inactive: secondRoot, archive: removedArchive });
    await shot('model-editor-removed-member');

    await loc('undo').focus();
    await page.keyboard.press('Meta+z');
    await waitStatus(/Edit undone/);
    assert.deepEqual((await current()).doc, beforeRemoval.doc);
    assert.equal(await objects().count(), 2);
    assert.equal((await currentPreview()).components.length, movedGroupPreview.components.length);
    await loc('redo').focus();
    await page.keyboard.press('Meta+Shift+z');
    await waitStatus(/Edit restored/);
    assert.deepEqual((await current()).doc, removed.doc);
    assert.equal(await objects().count(), 1);
    record('keyboard undo and redo restore and remove actual group member');
    await shot('model-editor-keyboard-redo');

    await objects().first().click();
    const emptyScene = await edit('remove-object', 'remove-source', rootId);
    assert.deepEqual(activeSourceIds(emptyScene.doc), []);
    assert.equal(await objects().count(), 0);
    const emptyPreview = await currentPreview();
    assert.deepEqual(emptyPreview.components, []);
    assert.equal(emptyPreview.bounds, null);
    assert.ok(await loc('empty').isVisible());
    assert.ok(await loc('save').isDisabled());
    assert.equal(await loc('inspect-name').innerText(), 'No object selected');
    for (const field of ['height', 'x', 'y', 'z']) {
      assert.equal(await loc(field).inputValue(), '', 'Stale numeric value after removing last object: ' + field);
      assert.ok(await loc(field).isDisabled());
    }
    for (const panel of ['transform-panel', 'curve-panel', 'parts-panel', 'material-panel']) {
      assert.equal(await loc(panel).isVisible(), false, 'Empty inspector panel remains visible: ' + panel);
    }
    assert.deepEqual(emptyScene.doc.sources, removed.doc.sources);
    record('removing last object clears active scene and disables save');
    await shot('model-editor-empty-scene');
    await loc('undo').focus();
    await page.keyboard.press('Meta+z');
    await waitStatus(/Edit undone/);
    assert.deepEqual((await current()).doc, removed.doc);
    assert.equal(await objects().count(), 1);
    assert.ok((await currentPreview()).components.length > 0);
    assert.equal(await loc('empty').isVisible(), false);
    assert.ok(await loc('save').isEnabled());
    await assertFullyFramed('last-source undo');
    record('undo restores real geometry after empty scene');
    await shot('model-editor-restored-scene');

    await click('new');
    await waitStatus(/New editable model/);
    const desktopRoundTrip = await importFile(glbFile);
    assert.equal(desktopRoundTrip.doc.sources[0].sha256, sha(editedBytes));
    record('desktop GLB reimports as editable source', { revision: desktopRoundTrip.doc.revision });

    // Reopen bytes frozen from the earlier signed Electron writer. A newly
    // created archive in this same package cannot detect a replay regression.
    const legacyReplayArchive = process.env.MORPHIV_QA_FROZEN_ARCHIVE || path.join(__dirname,'fixtures/morphiv-replay/legacy-electron-limestone.morphiv');
    const legacyArchiveRevision = '482abc2e635f3e6b6a0f64329e5f5c45e76b5521ce71a3804711b016ffded0b8';
    const legacySemanticRevision = '6619af13c1c17914a6363cda244a1c27f86b2d4f9c899b162ef6b15ae2eee31f';
    const legacyMasterHash = '979548f5c60fe5dc3a31a4962d1ae551763f992693a14731bd16ad86de93d7a9';
    assert.equal(loadPrototype(legacyReplayArchive).revision,legacyArchiveRevision);
    await pick(legacyReplayArchive);
    await click('open-archive');
    await waitStatus(/Saved model opened/);
    const legacyOpened = await current();
    assert.equal(legacyOpened.doc.revision,legacySemanticRevision);
    assert.ok(legacyOpened.doc.operations.some(operation => operation.kind === 'bend'));
    assert.ok(legacyOpened.doc.operations.some(operation => operation.kind === 'sculpt'));
    const legacyPreview = await page.evaluate(async id => {
      const { preview } = await window.gen3d.morphivOpen(id);
      return { bytes: Array.from(preview.bytes), materializer: preview.materializer, semanticRevision: preview.semanticRevision };
    },legacyOpened.doc.id);
    assert.equal(legacyPreview.semanticRevision,legacySemanticRevision);
    assert.equal(sha(Buffer.from(legacyPreview.bytes)),legacyMasterHash);
    assert.equal(legacyPreview.materializer.runtime.electron,await app.evaluate(() => process.versions.electron));
    record('frozen prior signed Electron bend and sculpt archive replays exactly', {
      archiveRevision: legacyArchiveRevision, semanticRevision: legacySemanticRevision, masterSHA256: legacyMasterHash,
      materializer: legacyPreview.materializer,
    });

    if (realFile) {
      await click('new');
      await waitStatus(/New editable model/);
      const realState = await importFile(realFile);
      assert.equal(realState.doc.sources[0].sha256, sha(await fs.readFile(realFile)));
      record('real owner GLB native import', { source: realState.doc.sources[0].sha256, name: realState.doc.name });
      await shot('model-editor-real-plant');
    }
    // Exercise an archive produced externally by the actual agent CLI, when provided.
    const externalArchive = process.env.MORPHIV_QA_EXTERNAL_ARCHIVE;
    if (externalArchive) {
      const archiveSemantic = JSON.parse(restoreRepresentation(externalArchive, 'semantic').toString());
      assert.equal(archiveSemantic.revision, process.env.MORPHIV_QA_EXTERNAL_REVISION);
      await pick(externalArchive);
      await click('open-archive');
      await waitStatus(/Saved model opened/);
      const externallyOpened = await current();
      assert.deepEqual(externallyOpened.doc, archiveSemantic);
      const actualSources = activeSourceIds(externallyOpened.doc);
      assert.equal(actualSources.length, 3);
      assert.equal(await objects().count(), 3);
      for (const source of externallyOpened.doc.sources) {
        assert.equal(sha(restoreRepresentation(externalArchive, 'source-' + source.id)), source.sha256);
        assert.equal(sha(await fs.readFile(path.join(externallyOpened.directory, 'sources', source.sha256 + '.glb'))), source.sha256);
      }
      const preview = await currentPreview();
      assert.ok(preview.bounds && preview.components.length >= 6);
      if (process.env.MORPHIV_QA_EXTERNAL_BOUNDS) {
        const expectedBounds = JSON.parse(process.env.MORPHIV_QA_EXTERNAL_BOUNDS);
        vector(preview.bounds.min, expectedBounds.min);
        vector(preview.bounds.max, expectedBounds.max);
      }
      const externalRoot = externallyOpened.doc.sources[0].id + ':root';
      await page.locator(`[data-me-object="${externalRoot}"]`).click();
      await tool('translate');
      const originalTranslation = preview.components.find(component => component.id === externalRoot).translation;
      assert.ok(Math.abs(originalTranslation[1]) > 0 && Math.abs(originalTranslation[1]) < 0.000001,
        'External fixture must have a genuine near-zero Y component');
      assert.equal(await loc('y').inputValue(), '0', 'Near-zero transform must visibly display zero');
      await fill('x', originalTranslation[0] + 0.25);
      const precise = await edit('transform', 'set-transform', externalRoot);
      assert.equal(precise.operation.translation[1], originalTranslation[1], 'Untouched raw near-zero Y was rounded away');
      assert.equal(precise.operation.translation[2], originalTranslation[2], 'Untouched Z changed');
      const precisePreview = await currentPreview();
      assert.equal(precisePreview.components.find(component => component.id === externalRoot).translation[1], originalTranslation[1]);
      await click('undo');
      await waitStatus(/Edit undone/);
      assert.deepEqual((await current()).doc, archiveSemantic);
      assert.equal((await currentPreview()).components.find(component => component.id === externalRoot).translation[1], originalTranslation[1]);
      record('near-zero transform displays 0 while untouched raw precision survives X edit and undo', {
        rawY: originalTranslation[1], displayedY: await loc('y').inputValue(),
      });
      await click('fit');
      await page.mouse.move(4, 4);
      await shot('model-editor-external-agent-scene');
      record('actual external agent archive opens with all three active sources', {
        revision: externallyOpened.doc.revision, sources: externallyOpened.doc.sources.map(source => source.sha256),
        bounds: preview.bounds,
      });
    }

    // Actual connected catalog search and import. No fetch or asset backend is replaced.
    await click('new');
    await waitStatus(/New editable model/);
    const catalogQuery = process.env.MORPHIV_QA_CATALOG_QUERY || 'japanese-laceleaf-maple';
    await fill('catalog-search', catalogQuery);
    await loc('catalog-search').press('Enter');
    await poll(async () => /Catalog matches|Catalog unavailable/.test(await loc('matches-label').innerText()), 120000, 'catalog search');
    assert.match(await loc('matches-label').innerText(), /Catalog matches/, await loc('catalog-results').innerText());
    const item = loc('catalog-results').locator('.me-catalog-item').filter({ hasText: /import/ }).first();
    await item.click();
    await waitStatus(/Catalog object added/, 150000);
    const managed = (await current()).doc.sources[0];
    assert.ok(managed.provenance.assetId && managed.provenance.catalogAssetId && managed.provenance.identityReview);
    const managedList = await page.evaluate(() => window.gen3d.plantList());
    const asset = managedList.find(item => item.assetId === managed.provenance.assetId);
    assert.ok(asset);
    assert.equal(asset.versions.find(version => version.versionId === managed.provenance.versionId).sha256, managed.sha256);
    record('live managed catalog import and identity hold', { catalogAssetId: managed.provenance.catalogAssetId, sha256: managed.sha256 });
    const managedState = await current();
    const managedSourceBytes = await fs.readFile(path.join(managedState.directory, 'sources', managed.sha256 + '.glb'));
    const managedGltf = await io.readBinary(managedSourceBytes);
    const selectedMaterialId = await loc('materials').inputValue();
    const selectedMaterialRecord = managed.materials.find(material => material.id === selectedMaterialId);
    const selectedTexture = managedGltf.getRoot().listMaterials()[selectedMaterialRecord.index].getBaseColorTexture();
    assert.ok(selectedTexture, 'The selected real catalog material must have a base-color texture');
    assert.equal(await loc('material-caption').innerText(), 'Texture tint');
    if (!(await loc('material-panel').isVisible())) await click('material-toggle');
    assert.equal((await loc('color-label').innerText()).trim(), 'Texture tint');
    record('actual textured material distinguishes tint from texture');

    // Restore the default inspector and verify the actual three-column workspace and help.
    if (await page.locator('.me-projects').evaluate(node => node.open)) await page.locator('.me-projects > summary').click();
    if (await page.locator('#me-advanced').evaluate(node => node.open)) await page.locator('#me-advanced > summary').click();
    if (await loc('parts-panel').isVisible()) await click('parts-toggle');
    if (await loc('material-panel').isVisible()) await click('material-toggle');
    if (await loc('curve-panel').isVisible()) await tool('select');
    await page.locator('.me-inspector').evaluate(node => { node.scrollTop = 0; });
    await page.locator('.me-left').evaluate(node => { node.scrollTop = 0; });
    record('desktop layout', await layout());
    await shot('model-editor-default');
    await hoverHelp();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1000, 700));
    await poll(() => page.evaluate(() => innerWidth <= 1000 && innerHeight <= 700), 30000, 'narrow window size');
    record('narrow layout', await layout());
    await shot('model-editor-narrow');
    assert.deepEqual(receipt.errors, []);
    receipt.verdict = receipt.exports.usdz?.blocked ? 'passed-with-native-export-blocked' : 'passed';
  } catch (error) {
    receipt.verdict = 'failed';
    receipt.failure = error.stack || String(error);
    if (page) await page.screenshot({ path: path.join(shots, 'model-editor-failure.png') }).catch(() => {});
    throw error;
  } finally {
    await fs.writeFile(path.join(root, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log('Receipt:', path.join(root, 'receipt.json'));
    await app.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
