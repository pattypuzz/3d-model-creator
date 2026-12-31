const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const output = path.resolve(process.argv[2]);
const reportPath = path.join(output, 'report.json');
const report = JSON.parse(fs.readFileSync(reportPath));
const shotsRoot = path.join(os.homedir(),'Developer','_shots',`asset-prototype-benchmark-${Date.now()}`);
let failures = 0;
let origin;
const repo = path.resolve(__dirname, '../..');
const roots = new Map([['repo', { directory: repo, allowed: new Set([
  'scripts/asset-prototype-bench/render.html',
  'scripts/asset-prototype-bench/render.mjs',
  'renderer/asset-prototype.mjs',
  'node_modules/three/build/three.module.js',
  'node_modules/three/examples/jsm/loaders/GLTFLoader.js',
  'node_modules/three/examples/jsm/loaders/DRACOLoader.js',
  'node_modules/three/examples/jsm/utils/BufferGeometryUtils.js',
  'node_modules/three/examples/jsm/libs/meshopt_decoder.module.js',
  'node_modules/three/examples/jsm/libs/draco/gltf/draco_decoder.js',
  'node_modules/three/examples/jsm/libs/draco/gltf/draco_decoder.wasm',
  'node_modules/three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js'
]) }]]);
const mime = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.gltf':'model/gltf+json',
  '.glb':'model/gltf-binary', '.wasm':'application/wasm', '.png':'image/png' };
function url(filename) {
  const directory = path.dirname(filename);
  let key = [...roots].find(([id,value]) => id !== 'repo' && value.directory === directory)?.[0];
  if (!key) {
    key = `files${roots.size}`;
    roots.set(key, { directory, allowed: new Set() });
  }
  const {allowed} = roots.get(key);
  const basename = path.basename(filename);
  allowed.add(basename);
  // The benchmark itself writes these manifests. Only their declared content-addressed files are served.
  if (path.extname(filename) === '.gltf') {
    const document = JSON.parse(fs.readFileSync(filename));
    for (const buffer of document.buffers || []) {
      if (!buffer.uri) continue;
      if (!/^resources\/[a-f0-9]{64}\.bin$/.test(buffer.uri)) throw new Error('Unexpected external resource path');
      allowed.add(buffer.uri);
    }
  } else if (basename === 'manifest.json') {
    const manifest = JSON.parse(fs.readFileSync(filename));
    for (const digest of Object.keys(manifest.blobs)) {
      if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Unexpected prototype resource path');
      allowed.add(`blobs/${digest}`);
    }
  }
  return `${origin}/${key}/${encodeURIComponent(basename)}`;
}
app.whenReady().then(async () => {
  // Loopback HTTP is a browser secure context. Bind an ephemeral port and expose only registered roots.
  const server = http.createServer((request, response) => {
    try {
      if (request.method !== 'GET') { response.writeHead(405).end('Method not allowed'); return; }
      const parts = new URL(request.url, 'http://localhost').pathname.split('/').slice(1).map(decodeURIComponent);
      const route = roots.get(parts.shift());
      if (!route || parts.some(part => !part || part === '.' || part === '..' || part.includes('/') || part.includes('\\') || part.includes('\0'))) {
        response.writeHead(404).end('Missing route'); return;
      }
      const relative = parts.join('/');
      if (!route.allowed.has(relative)) { response.writeHead(403).end('Forbidden'); return; }
      const root = fs.realpathSync(route.directory);
      const filename = fs.realpathSync(path.resolve(root, ...parts));
      if (!filename.startsWith(root + path.sep)) { response.writeHead(403).end('Forbidden'); return; }
      const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let stat;
      try { stat = fs.fstatSync(fd); } catch (error) { fs.closeSync(fd); throw error; }
      if (!stat.isFile()) { fs.closeSync(fd); response.writeHead(404).end('Missing file'); return; }
      response.writeHead(200, { 'Content-Type': mime[path.extname(filename)] || 'application/octet-stream',
        'Content-Length': stat.size, 'Cache-Control': 'no-store, no-cache' });
      const stream = fs.createReadStream(filename, { fd, autoClose: true });
      response.once('close', () => stream.destroy());
      stream.on('error', () => response.destroy()).pipe(response);
    } catch (error) {
      if (response.headersSent) response.destroy();
      else response.writeHead(404).end('File unavailable');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  const window = new BrowserWindow({ width: 560, height: 560, show: false, webPreferences: { backgroundThrottling: false } });
  window.webContents.on('console-message', (_event, ...args) => console.error('renderer:', ...args));
  await window.loadURL(`${origin}/repo/scripts/asset-prototype-bench/render.html`);
  const wc = window.webContents;
  report.renderer = await wc.executeJavaScript(`new Promise((resolve,reject) => {
    const started = performance.now();
    const poll = () => window.benchmarkEnvironment ? resolve(window.benchmarkEnvironment) :
      performance.now()-started>15000 ? reject(new Error('Renderer module did not initialize')) : setTimeout(poll,50);
    poll();
  })`);
  report.renderer.screenshots = shotsRoot;
  report.renderer.samplePolicy = process.argv.includes('--render-all') ? 'all GLBs' : 'mature or first GLB per family plus year 5 when available, for same-family browser cache reuse';
  for (const [familyIndex, family] of report.families.entries()) {
    const glbs = family.representations.filter(rep=>rep.renderFiles?.raw);
    const mature = glbs.find(rep=>/mature/i.test(`${rep.id} ${JSON.stringify(rep.state)}`)) || glbs[0];
    const year5 = glbs.find(rep=>/year[ _-]?5\b/i.test(`${rep.id} ${JSON.stringify(rep.state)}`));
    const selected = [...new Set([mature, year5, ...(process.argv.includes('--render-all') ? glbs : [])].filter(Boolean))];
    const manifestUrl = url(path.join(output, `family-${familyIndex}`, 'prototype', 'manifest.json'));
    const portableBase = new URL('.', manifestUrl).href;
    for (const rep of selected) {
      if (!rep.renderFiles?.raw) continue;
      try {
        const urls = Object.fromEntries(Object.entries(rep.renderFiles).map(([key,file]) => [key,url(file)]));
        const portable = {base:portableBase, representationId:rep.id, manifestBytes:family.totals.prototype.manifestBytes};
        const result = await wc.executeJavaScript(`window.benchmark(${JSON.stringify(urls)},${JSON.stringify(portable)})`);
        const imageDir = path.join(shotsRoot, rep.outputKey);
        fs.mkdirSync(imageDir, { recursive: true });
        for (const [variant, stats] of Object.entries(result)) {
          if (!stats.pngs) continue;
          stats.pngs.forEach((png, index) => fs.writeFileSync(path.join(imageDir, `${variant}-${index}.png`), Buffer.from(png, 'base64')));
          delete stats.pngs;
        }
        rep.render = result;
        if (['raw','prototype','external','portable'].some(key=>!result[key] || result[key].error) ||
          ['prototype','external','portable'].some(key=>result[key]?.comparisons?.length!==3 || result[key].comparisons.some(view=>!view.exact))) failures++;
      } catch (error) { rep.render = { error: String(error) }; failures++; }
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(`Rendered ${family.id}/${rep.id}`);
    }
  }
  report.renderer.verificationFailures = failures;
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  window.destroy();
  server.close();
  app.exit(failures ? 1 : 0);
}).catch(error => { console.error(error); app.exit(1); });
