/** CI only. All models, profiles and archives are synthetic and ephemeral. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Document, NodeIO } from '@gltf-transform/core';
import { _electron, chromium } from 'playwright-core';
import * as THREE from 'three';
import sharp from 'sharp';
import { MorphivWorkspace } from '../lib/morphivWorkspace.mjs';
import enhancement from '../lib/plantEnhancement.js';
import { openMorphivArchive } from './morphiv-portable-reader.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const io = new NodeIO();
const permittedFile = /^(manifest\.json|blobs\/[a-f0-9]{64})$/;
const [mode, executable] = process.argv.slice(2);
assert.ok(mode === 'reader' || (mode === 'desktop' && executable),
  'Usage: morphiv-cross-platform-smoke.mjs reader | desktop PACKAGED_EXECUTABLE');
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ui-workflow-morphiv-ci-')));

async function fixture() {
  const geometry = new THREE.SphereGeometry(1, 32, 24);
  geometry.scale(0.65, 0.8, 0.5);
  geometry.translate(0, 0.8, 0);
  const document = new Document();
  const buffer = document.createBuffer();
  const accessor = (type, array) => document.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const material = document.createMaterial('Synthetic stone').setBaseColorFactor([0.6, 0.45, 0.3, 1]);
  const primitive = document.createPrimitive().setMaterial(material)
    .setAttribute('POSITION', accessor('VEC3', geometry.attributes.position.array))
    .setAttribute('NORMAL', accessor('VEC3', geometry.attributes.normal.array))
    .setAttribute('TEXCOORD_0', accessor('VEC2', geometry.attributes.uv.array))
    .setIndices(accessor('SCALAR', geometry.index.array));
  const mesh = document.createMesh('Synthetic mesh').addPrimitive(primitive);
  const scene = document.createScene().addChild(document.createNode('Synthetic object').setMesh(mesh));
  document.getRoot().setDefaultScene(scene);
  geometry.dispose();
  return Buffer.from(await io.writeBinary(document));
}

function archiveLoader(directory) {
  return async (relative, limit = Number.MAX_SAFE_INTEGER) => {
    assert.match(relative, permittedFile);
    const file = path.join(directory, relative);
    const info = await fs.stat(file);
    assert.ok(info.isFile() && info.size <= limit, 'Archive exceeds resource limit');
    return new Uint8Array(await fs.readFile(file));
  };
}

async function verifyArchive(directory, document, sourceBytes, masterBytes) {
  const load = archiveLoader(directory);
  const opened = await openMorphivArchive(load);
  const sourceId = document.sources[0].id;
  assert.deepEqual(opened.document, document);
  assert.deepEqual(opened.activeSourceIds, [sourceId]);
  assert.deepEqual(Buffer.from(await opened.restore(`source-${sourceId}`)), sourceBytes);
  assert.deepEqual(Buffer.from(await opened.restore('master')), masterBytes);
  const verified = await opened.verifyAll();
  assert.equal(verified.length, 3);
  const master = opened.manifest.representations.find(item => item.id === 'master');
  const target = 'blobs/' + master.chunks.at(-1).hash;
  // Mutating away from source does not change the generated on-disk fixture.
  const corrupt = async (relative, limit) => {
    const bytes = await load(relative, limit);
    if (relative === target) bytes[0] ^= 1;
    return bytes;
  };
  await assert.rejects(async () => (await openMorphivArchive(corrupt)).restore('master'), /hash integrity/i);
  console.log('PASS independent Node source/master/semantic restoration and tamper rejection');
  return { verified, target };
}

async function browserReader(directory, expected, target) {
  const reader = await fs.readFile(new URL('./morphiv-portable-reader.mjs', import.meta.url));
  const load = archiveLoader(directory);
  const server = createServer(async (request, response) => {
    try {
      if (request.url === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Morphiv synthetic proof</title>');
      } else if (request.url === '/reader.mjs') {
        response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(reader);
      } else if (request.url?.startsWith('/archive/')) {
        const bytes = await load(request.url.slice('/archive/'.length));
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes);
      } else response.writeHead(404).end();
    } catch { response.writeHead(404).end(); }
  });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const actual = await page.evaluate(async target => {
      const { openMorphivArchive } = await import('/reader.mjs');
      const load = async relative => {
        const result = await fetch('/archive/' + relative, { redirect: 'error' });
        if (!result.ok || !result.body) throw new Error('Resource unavailable');
        return result.body;
      };
      const opened = await openMorphivArchive(load);
      const verified = await opened.verifyAll();
      let rejected = false;
      try {
        const damaged = await openMorphivArchive(async relative => {
          const stream = await load(relative);
          if (relative !== target) return stream;
          const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
          bytes[0] ^= 1;
          return bytes;
        });
        await damaged.restore('master');
      } catch (error) { rejected = /hash integrity/i.test(error.message); }
      if (!rejected) throw new Error('Corrupt master blob was not rejected');
      return verified;
    }, target);
    assert.deepEqual(actual, expected);
    console.log(`PASS independent Chromium ${browser.version()} source/master/semantic restoration and tamper rejection`);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

async function reader() {
  const source = await fixture();
  const workspace = new MorphivWorkspace(path.join(root, 'workspace'));
  const created = await workspace.create({ name: 'CI synthetic model' });
  const added = await workspace.add(created.document.id, created.document.revision, source, { name: 'Stone' });
  const document = added.document;
  const edited = await workspace.apply(document.id, document.revision, {
    kind: 'set-transform', target: document.sources[0].id + ':root', translation: [2, 0, 0],
  });
  const directory = path.join(root, 'synthetic.morphiv');
  await workspace.save(edited.document.id, edited.document.revision, directory);
  assert.deepEqual(edited.document.operations.map(operation => operation.kind), ['set-transform']);
  assert.notEqual(sha(edited.preview.bytes), sha(source));
  const { verified, target } = await verifyArchive(directory, edited.document, source, Buffer.from(edited.preview.bytes));
  await browserReader(directory, verified, target);
}

async function desktop() {
  const file = path.join(root, 'synthetic.glb');
  const source = await fixture();
  await fs.writeFile(file, source);
  const profile = path.join(root, 'userData');
  const documents = path.join(root, 'documents');
  const exports = path.join(root, 'exports');
  for (const item of [profile, documents, exports]) await fs.mkdir(item);
  const app = await _electron.launch({
    executablePath: path.resolve(executable),
    args: [`--user-data-dir=${profile}`, '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: { ...process.env, NODE_ENV: 'test', ISCAPE_PLANT_E2E_ROOT: root }, timeout: 60000,
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const identity = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged, profile: app.getPath('userData'), documents: app.getPath('documents'),
      package: app.getAppPath(), version: process.versions.electron, architecture: process.arch,
    }));
    assert.equal(identity.packaged, true);
    assert.equal(await fs.realpath(identity.profile), profile);
    assert.equal(await fs.realpath(identity.documents), documents);
    assert.equal(path.basename(identity.package), 'app.asar');
    assert.equal(identity.version, '45.8.3');
    assert.equal(identity.architecture, 'x64');
    await assert.rejects(fs.access(path.join(profile, 'keys.enc')), { code: 'ENOENT' });
    console.log(`PASS packaged Electron ${identity.version} x64 editor startup with isolated profile`);

    const loc = name => page.locator('#me-' + name);
    const pick = chosen => app.evaluate(({ dialog }, selection) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
    }, chosen);
    async function status(pattern) {
      const deadline = Date.now() + 60000;
      do {
        const state = await loc('status').evaluate(node => ({ text: node.innerText, error: node.classList.contains('me-error') }));
        assert.ok(!state.error, state.text);
        if (pattern.test(state.text) && await loc('import').isEnabled()) return state.text;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      throw new Error('Timed out waiting for ' + pattern);
    }
    async function current() {
      const projectId = await loc('project-list').inputValue();
      assert.ok(projectId, 'No current project');
      return page.evaluate(async id => {
        const snapshot = await window.gen3d.morphivOpen(id);
        return { document: snapshot.document, bytes: Array.from(snapshot.preview.bytes), bounds: snapshot.preview.bounds };
      }, projectId);
    }
    async function save(format) {
      await pick(exports);
      await page.locator(`[data-me-output="${format}"]`).click();
      await loc('save').click();
      const message = await status(/^Saved /);
      const saved = await fs.realpath(message.slice('Saved '.length));
      const relative = path.relative(exports, saved);
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Unexpected export location');
      return saved;
    }
    await page.locator('[data-tab="morphiv"]').click();
    await loc('import').waitFor({ state: 'visible' });
    await pick(file);
    await loc('import').click();
    await status(/Imported object added/);
    const imported = await current();
    assert.equal(imported.document.sources.length, 1);
    assert.equal(imported.document.sources[0].sha256, sha(source));
    const canvas = page.locator('#me-render canvas');
    await canvas.waitFor({ state: 'visible' });
    const png = await canvas.evaluate(item => item.toDataURL('image/png'));
    const { data, info } = await sharp(Buffer.from(png.split(',')[1], 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const background = data.subarray(0, info.channels);
    let occupied = 0;
    for (let index = 0; index < data.length; index += info.channels) {
      if (background.some((value, channel) => Math.abs(data[index + channel] - value) > 6)) occupied++;
    }
    assert.ok(occupied > info.width * info.height * 0.01, 'Rendered geometry is absent from canvas');
    console.log('PASS UI import, source SHA and actual software-rendered canvas');

    await loc('height').fill('2.4');
    await loc('height').press('Enter');
    await status(/Edit applied/);
    const edited = await current();
    assert.notEqual(edited.document.revision, imported.document.revision);
    assert.equal(edited.document.operations.at(-1).kind, 'set-height');
    assert.ok(Math.abs(edited.bounds.size[1] - 2.4) < 0.0001, 'Edited geometry has incorrect height');
    const master = Buffer.from(edited.bytes);
    const archive = await save('master');
    await verifyArchive(archive, edited.document, source, master);
    const glb = await save('glb');
    const bytes = await fs.readFile(glb);
    const receipt = await readJson(path.join(path.dirname(glb), 'receipt.json'));
    assert.equal(receipt.semanticRevision, edited.document.revision);
    assert.equal(receipt.output.sha256, sha(bytes));
    assert.equal(receipt.masterSHA256, sha(master));
    assert.deepEqual(enhancement.parseGlb(bytes).remaining, enhancement.parseGlb(master).remaining);
    assert.ok((await io.readBinary(bytes)).getRoot().listMeshes().length > 0);
    assert.deepEqual(await fs.readFile(file), source, 'Original synthetic file was modified');
    assert.deepEqual(errors, []);
    console.log('PASS UI height edit, archive save, exact master binding and standalone GLB export');
  } finally { await app.close(); }
}

try {
  if (process.env.CI === 'true') assert.equal(process.arch, 'x64', 'CI expects x64');
  if (mode === 'desktop') await desktop();
  else await reader();
} catch (error) {
  console.error('FAIL ' + mode + ': ' + String(error.message).replaceAll(root, '<synthetic-fixture>'));
  process.exitCode = 1;
}
