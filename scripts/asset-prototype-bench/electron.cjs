const { app, BrowserWindow, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

protocol.registerSchemesAsPrivileged([{ scheme: 'bench', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true
} }]);
const output = path.resolve(process.argv[2]);
const reportPath = path.join(output, 'report.json');
const report = JSON.parse(fs.readFileSync(reportPath));
const shotsRoot = path.join(os.homedir(),'Developer','_shots',`asset-prototype-benchmark-${Date.now()}`);
let failures = 0;
const roots = new Map([['repo', path.resolve(__dirname, '../..')]]);
const mime = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.gltf':'model/gltf+json',
  '.glb':'model/gltf-binary', '.wasm':'application/wasm', '.png':'image/png' };
function url(filename) {
  const directory = path.dirname(filename);
  let key = [...roots].find(([,value]) => value === directory)?.[0];
  if (!key) {
    key = `files${roots.size}`;
    roots.set(key, directory);
  }
  return `bench://local/${key}/${encodeURIComponent(path.basename(filename))}`;
}
app.whenReady().then(async () => {
  protocol.handle('bench', request => {
    try {
      const parts = new URL(request.url).pathname.split('/').slice(1).map(decodeURIComponent);
      const root = roots.get(parts.shift());
      if (!root) return new Response('Missing route', { status: 404 });
      const filename = path.resolve(root, ...parts);
      if (!filename.startsWith(root + path.sep)) return new Response('Forbidden', { status: 403 });
      const bytes = fs.readFileSync(filename);
      return new Response(bytes, { headers: { 'Content-Type': mime[path.extname(filename)] || 'application/octet-stream',
        'Cache-Control': 'no-store, no-cache' } });
    } catch (error) { return new Response(String(error), {status: 404}); }
  });
  const window = new BrowserWindow({ width: 560, height: 560, show: false, webPreferences: { backgroundThrottling: false } });
  window.webContents.on('console-message', (_event, ...args) => console.error('renderer:', ...args));
  await window.loadURL('bench://local/repo/scripts/asset-prototype-bench/render.html');
  const wc = window.webContents;
  report.renderer = await wc.executeJavaScript(`new Promise((resolve,reject) => {
    const started = performance.now();
    const poll = () => window.benchmarkEnvironment ? resolve(window.benchmarkEnvironment) :
      performance.now()-started>15000 ? reject(new Error('Renderer module did not initialize')) : setTimeout(poll,50);
    poll();
  })`);
  report.renderer.screenshots = shotsRoot;
  report.renderer.samplePolicy = process.argv.includes('--render-all') ? 'all GLBs' : 'one GLB per family, mature when labeled otherwise first';
  for (const family of report.families) {
    const glbs = family.representations.filter(rep=>rep.renderFiles?.raw);
    const selected = process.argv.includes('--render-all') ? glbs : [glbs.find(rep=>/mature/i.test(`${rep.id} ${JSON.stringify(rep.state)}`)) || glbs[0]].filter(Boolean);
    for (const rep of selected) {
      if (!rep.renderFiles?.raw) continue;
      try {
        const urls = Object.fromEntries(Object.entries(rep.renderFiles).map(([key,file]) => [key,url(file)]));
        const result = await wc.executeJavaScript(`window.benchmark(${JSON.stringify(urls)})`);
        const imageDir = path.join(shotsRoot, rep.outputKey);
        fs.mkdirSync(imageDir, { recursive: true });
        for (const [variant, stats] of Object.entries(result)) {
          if (!stats.pngs) continue;
          stats.pngs.forEach((png, index) => fs.writeFileSync(path.join(imageDir, `${variant}-${index}.png`), Buffer.from(png, 'base64')));
          delete stats.pngs;
        }
        rep.render = result;
        if (['raw','prototype','external'].some(key=>!result[key] || result[key].error) ||
          ['prototype','external'].some(key=>result[key]?.comparisons?.length!==3 || result[key].comparisons.some(view=>!view.exact))) failures++;
      } catch (error) { rep.render = { error: String(error) }; failures++; }
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(`Rendered ${family.id}/${rep.id}`);
    }
  }
  report.renderer.verificationFailures = failures;
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  window.destroy();
  app.exit(failures ? 1 : 0);
}).catch(error => { console.error(error); app.exit(1); });
