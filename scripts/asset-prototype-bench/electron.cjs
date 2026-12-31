const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { gzipSync } = require('node:zlib');
const { parseGlb } = require('./external.cjs');

const output = path.resolve(process.argv[2]);
const reportPath = path.join(output, 'report.json');
const report = JSON.parse(fs.readFileSync(reportPath));
const shotsRoot = path.join(os.homedir(),'Developer','_shots',`asset-prototype-benchmark-${Date.now()}`);
let failures = 0;
let origin, familyScope, activeHttp;
const repo = path.resolve(__dirname, '../..');
const roots = new Map([
  ['repo', {directory:repo, allowed:new Set([
    'scripts/asset-prototype-bench/render.html',
    'scripts/asset-prototype-bench/render.mjs',
    'renderer/asset-prototype.mjs'
  ])}],
  // The worktree may have a shared node_modules symlink. Resolve this one trusted
  // package root explicitly; no requests can follow arbitrary repo symlinks.
  ['three', {directory:fs.realpathSync(path.join(repo,'node_modules','three')), allowed:new Set([
    'build/three.module.js',
    'examples/jsm/loaders/GLTFLoader.js',
    'examples/jsm/loaders/DRACOLoader.js',
    'examples/jsm/utils/BufferGeometryUtils.js',
    'examples/jsm/utils/SkeletonUtils.js',
    'examples/jsm/libs/meshopt_decoder.module.js',
    'examples/jsm/libs/draco/gltf/draco_decoder.js',
    'examples/jsm/libs/draco/gltf/draco_decoder.wasm',
    'examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js'
  ])}]
]);
const mime = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.gltf':'model/gltf+json',
  '.glb':'model/gltf-binary', '.wasm':'application/wasm', '.png':'image/png' };
function resolveFile(route,relative) {
  const root = fs.realpathSync(route.directory);
  const filename = fs.realpathSync(path.resolve(root,relative));
  if (!filename.startsWith(root + path.sep)) throw new Error('Resource escaped registered directory');
  return filename;
}
function registerFile(route, relative, compress) {
  if (route.allowed.has(relative)) return;
  if (compress) {
    const file = resolveFile(route,relative);
    const bytes = fs.readFileSync(file);
    const encoded = gzipSync(bytes,{level:6,mtime:0});
    if (encoded.length < bytes.length) route.compressed.set(relative,encoded);
  }
  route.allowed.add(relative);
}
function url(filename) {
  const directory = path.dirname(filename);
  let key = [...roots].find(([id,value]) => id.startsWith('files') && value.directory === directory && value.familyScope === familyScope)?.[0];
  if (!key) {
    key = `files${roots.size}`;
    roots.set(key, { directory, familyScope, allowed: new Set(), compressed: new Map() });
  }
  const route = roots.get(key);
  const basename = path.basename(filename);
  registerFile(route,basename,true);
  // The benchmark itself writes these manifests. Only their declared content-addressed files are served.
  if (path.extname(filename) === '.gltf') {
    const document = JSON.parse(fs.readFileSync(filename));
    for (const buffer of document.buffers || []) {
      if (!buffer.uri) continue;
      if (!/^resources\/[a-f0-9]{64}\.bin$/.test(buffer.uri)) throw new Error('Unexpected external resource path');
      registerFile(route,buffer.uri,true);
    }
  } else if (basename === 'manifest.json') {
    const manifest = JSON.parse(fs.readFileSync(filename));
    for (const digest of Object.keys(manifest.blobs)) {
      if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Unexpected prototype resource path');
      registerFile(route,`blobs/${digest}`,false);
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
      const filename = resolveFile(route,relative);
      const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let stat;
      try { stat = fs.fstatSync(fd); } catch (error) { fs.closeSync(fd); throw error; }
      if (!stat.isFile()) { fs.closeSync(fd); response.writeHead(404).end('Missing file'); return; }
      const gzip = /\bgzip\b/.test(request.headers['accept-encoding'] || '') && route.compressed?.get(relative);
      const declaredBytes = gzip ? gzip.length : stat.size;
      const measurement = activeHttp;
      if (measurement) {
        measurement.requests++;
        measurement.requestHeaderBytesEstimate += Buffer.byteLength(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n` +
          request.rawHeaders.reduce((result,value,index) => result + value + (index%2 ? '\r\n' : ': '),'') + '\r\n');
        response.once('finish',()=>{
          measurement.completedRequests++;
          measurement.payloadBytes += declaredBytes;
          measurement.responseHeaderBytes += Buffer.byteLength(response._header || '');
        });
      }
      response.writeHead(200, { 'Content-Type': mime[path.extname(filename)] || 'application/octet-stream',
        'Content-Length': declaredBytes, ...(gzip ? {'Content-Encoding':'gzip'} : {}), 'Vary':'Accept-Encoding',
        'Cache-Control': route.familyScope === undefined || new URL(request.url,'http://localhost').searchParams.has('framing') ? 'no-store' : 'public, max-age=31536000, immutable' });
      if (gzip) { fs.closeSync(fd); response.end(gzip); return; }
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
  const browserErrors = [];
  window.webContents.on('console-message', (_event,level,message,...args) => {
    console.error('renderer:',level,message,...args);
    if (level === 3 || /GLTFLoader.*(?:load texture|missing URI)|Refused to.*Content Security Policy|Benchmark CSP violation/i.test(message)) browserErrors.push(String(message));
  });
  const wc = window.webContents;
  let initializing = true;
  wc.on('render-process-gone', (_event,details)=>console.error('Benchmark renderer process gone:', details));
  const filter = {urls:[`${origin}/*`]};
  wc.session.webRequest.onCompleted(filter,details=>{
    if (initializing || details.statusCode>=400) console.log('Benchmark HTTP:',details.statusCode, new URL(details.url).pathname);
  });
  wc.session.webRequest.onErrorOccurred(filter,details=>console.error('Benchmark HTTP failed:',details.error,new URL(details.url).pathname));
  await window.loadURL(`${origin}/repo/scripts/asset-prototype-bench/render.html`);
  report.renderer = await wc.executeJavaScript(`new Promise((resolve,reject) => {
    const started = performance.now();
    const poll = () => window.benchmarkError ? reject(new Error(window.benchmarkError)) : window.benchmarkEnvironment ? resolve(window.benchmarkEnvironment) :
      performance.now()-started>15000 ? reject(new Error('Renderer module did not initialize; document state '+document.readyState)) : setTimeout(poll,50);
    poll();
  })`);
  initializing = false;
  report.renderer.gpuFeatures = app.getGPUFeatureStatus();
  report.renderer.screenshots = shotsRoot;
  report.renderer.httpAccounting = 'completed response body bytes actually served (after HTTP content encoding), serialized response headers and estimated request header bytes; excludes TCP/TLS and unmeasured camera preflight';
  report.renderer.samplePolicy = process.argv.includes('--render-all') ? 'all GLBs' : 'mature or first GLB per family, then year 5 or next available GLB, plus an animated source when present; cold family first, warm shared HTTP/reader caches next';
  let orderIndex = 0;
  for (const [familyIndex, family] of report.families.entries()) {
    familyScope = familyIndex;
    const glbs = family.representations.filter(rep=>rep.renderFiles?.raw);
    const mature = glbs.find(rep=>/mature/i.test(`${rep.id} ${JSON.stringify(rep.state)}`)) || glbs[0];
    const year5 = glbs.find(rep=>/year[ _-]?5\b/i.test(`${rep.id} ${JSON.stringify(rep.state)}`));
    const nextStage = year5 || glbs.find(rep=>rep!==mature);
    const animated = glbs.find(rep=>parseGlb(fs.readFileSync(rep.sourcePath)).document.animations?.length);
    const selected = [...new Set([mature, nextStage, animated, ...(process.argv.includes('--render-all') ? glbs : [])].filter(Boolean))];
    const manifestUrl = url(path.join(output, `family-${familyIndex}`, 'prototype', 'manifest.json'));
    const portableBase = new URL('.', manifestUrl).href;
    for (const [sampleIndex,rep] of selected.entries()) {
      if (!rep.renderFiles?.raw) continue;
      const errorsBefore = browserErrors.length;
      try {
        const source = parseGlb(fs.readFileSync(rep.sourcePath)).document;
        rep.renderExpectedAnimationClips = source.animations?.length || 0;
        const urls = Object.fromEntries(Object.entries(rep.renderFiles).map(([key,file]) => [key,url(file)]));
        const portable = {base:portableBase, representationId:rep.id, manifestBytes:family.totals.prototype.manifestBytes};
        await wc.executeJavaScript(`window.prepareBenchmark(${JSON.stringify(urls.raw)})`);
        const keys = Object.keys(urls).concat('portable');
        const rotation = orderIndex++ % keys.length;
        const order = keys.slice(rotation).concat(keys.slice(0,rotation));
        const http = {};
        rep.renderCachePhase = sampleIndex === 0 ? 'cold-family' : 'warm-family-next-stage';
        rep.renderOrder = order;
        for (const variant of order) {
          activeHttp = {requests:0, completedRequests:0, payloadBytes:0, requestHeaderBytesEstimate:0, responseHeaderBytes:0};
          try {
            await wc.executeJavaScript(`window.benchmarkOne(${JSON.stringify(variant)},${JSON.stringify(variant === 'portable' ? portable.base : urls[variant])},${JSON.stringify(portable)})`);
            http[variant] = activeHttp;
          } finally { activeHttp = undefined; }
        }
        const result = await wc.executeJavaScript('window.finishBenchmark()');
        for (const [variant,stats] of Object.entries(result)) stats.http = http[variant];
        const imageDir = path.join(shotsRoot, rep.outputKey);
        fs.mkdirSync(imageDir, { recursive: true });
        for (const [variant, stats] of Object.entries(result)) {
          if (!stats.pngs) continue;
          stats.pngs.forEach((png, index) => fs.writeFileSync(path.join(imageDir, `${variant}-${index}.png`), Buffer.from(png, 'base64')));
          delete stats.pngs;
        }
        rep.render = result;
        rep.renderBrowserErrors = browserErrors.slice(errorsBefore);
        const raw = result.raw;
        const textureSignature = stats=>JSON.stringify([stats.expectedReferencedTextures,stats.decodedTextures,stats.decodedImages,stats.decodedImageDimensions,stats.decodedTextureRGBA8EstimateBytes]);
        const lossless = ['prototype','external','portable'];
        if (rep.renderBrowserErrors.length || raw?.animationClips?.length !== rep.renderExpectedAnimationClips ||
          lossless.some(key=>!result[key] || textureSignature(result[key])!==textureSignature(raw) || JSON.stringify(result[key].animationClips)!==JSON.stringify(raw?.animationClips)) ||
          ['raw','prototype','external','portable'].some(key=>!result[key] || result[key].error) ||
          ['prototype','external','portable'].some(key=>result[key]?.comparisons?.length!==3 || result[key].comparisons.some(view=>!view.exact))) failures++;
      } catch (error) { rep.render = { error: String(error) }; rep.renderBrowserErrors = browserErrors.slice(errorsBefore); failures++; }
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(`Rendered ${family.id}/${rep.id}`);
    }
    for (const route of roots.values()) if (route.familyScope === familyScope) route.compressed.clear();
  }
  if (report.assemblyInput) {
    familyScope = 'assembly';
    const input = report.assemblyInput;
    const manifestUrl = url(path.join(input.packageDir,'manifest.json'));
    const originals = Object.fromEntries(Object.entries(input.originals).map(([id,value])=>[id,url(value.file)]));
    const plan = {base:new URL('.',manifestUrl).href,selection:input.selection,originals};
    const errorStart = browserErrors.length;
    try {
      const result = await wc.executeJavaScript(`window.benchmarkAssembly(${JSON.stringify(plan)})`);
      const imageDir = path.join(shotsRoot,'assembly');
      fs.mkdirSync(imageDir,{recursive:true});
      for (const variant of ['raw','portable']) {
        result[variant].pngs.forEach((png,index)=>fs.writeFileSync(path.join(imageDir,`${variant}-${index}.png`),Buffer.from(png,'base64')));
        delete result[variant].pngs;
      }
      result.browserErrors = browserErrors.slice(errorStart);
      const textureSignature = value=>JSON.stringify([value.decodedImages,value.decodedTextures,value.decodedImageDimensions,value.decodedTextureRGBA8EstimateBytes]);
      const unique = new Set(input.selection.instances.map(instance=>instance.representationId)).size;
      if (result.runtimeErrors.length || result.browserErrors.length || result.selectionStatus!=='research-preview' ||
        result.raw.instanceCount!==input.selection.instances.length || result.portable.instanceCount!==result.raw.instanceCount ||
        result.raw.uniqueModels!==unique || result.portable.uniqueModels!==unique ||
        ['raw','portable'].some(variant=>result[variant].repeatRenderComparisons?.length!==3 || result[variant].repeatRenderComparisons.some(view=>!view.exact)) ||
        result.portable.comparisons.length!==3 || result.portable.comparisons.some(view=>!view.exact) ||
        textureSignature(result.raw)!==textureSignature(result.portable)) failures++;
      report.assembly = result;
    } catch(error) {
      report.assembly = {error:String(error),browserErrors:browserErrors.slice(errorStart)};
      failures++;
    }
    console.log(`Rendered assembly ${input.selection.id}`);
  }
  report.renderer.verificationFailures = failures;
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  window.destroy();
  server.close();
  app.exit(failures ? 1 : 0);
}).catch(error => { console.error(error); app.exit(1); });
