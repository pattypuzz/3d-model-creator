/**
 * Electron main process for "3D Model Creator".
 *
 * Holds ALL network logic + ALL keys. The renderer never sees a key and never makes a direct API
 * call — it talks only through the contextBridge in preload.js, which forwards to the IPC handlers
 * below. Keys are decrypted from the macOS Keychain (lib/keyStore.js) only at call time.
 *
 * Window security: contextIsolation: true, nodeIntegration: false, sandbox-friendly preload.
 */
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const keyStore = require('./lib/keyStore.js');
const { generate, downloadToBuffer } = require('./lib/falClient.js');
const { generateConcept } = require('./lib/concept.js');
const { critiqueAll } = require('./lib/critique.js');

/** Default output directory: ~/Documents/3D Model Creator/output */
function defaultOutputDir() {
  return path.join(app.getPath('documents'), '3D Model Creator', 'output');
}

/** Where the chosen output dir is remembered (NOT a secret — just a path string). */
function outputPrefPath() {
  return path.join(app.getPath('userData'), 'output-dir.json');
}

function getOutputDir() {
  try {
    const txt = fs.readFileSync(outputPrefPath(), 'utf8');
    const obj = JSON.parse(txt);
    if (obj && typeof obj.dir === 'string' && obj.dir.trim()) return obj.dir;
  } catch {
    /* fall through to default */
  }
  return defaultOutputDir();
}

function setOutputDir(dir) {
  fs.mkdirSync(path.dirname(outputPrefPath()), { recursive: true });
  fs.writeFileSync(outputPrefPath(), JSON.stringify({ dir }, null, 2));
}

/** Slugify for output filename. @param {string} s */
function slug(s) {
  return (
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 48) || 'model'
  );
}

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0b1622',
    title: '3D Model Creator',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload uses require(); contextIsolation still fully isolates the page
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Open external links (e.g. a "show in finder" link) in the OS, never in-window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// --- custom protocol so the renderer can load saved GLB files without exposing the filesystem ---
// We register `glbfile://<absolute-path>` and resolve it ourselves, confined to readable .glb/.gltf.
function registerGlbProtocol() {
  protocol.handle('glbfile', async (request) => {
    try {
      const u = new URL(request.url);
      // The encoded absolute path is the host+pathname; decode it back to a real path.
      const encoded = request.url.slice('glbfile://'.length);
      const filePath = decodeURIComponent(encoded);
      const ext = path.extname(filePath).toLowerCase();
      if (ext !== '.glb' && ext !== '.gltf') {
        return new Response('forbidden', { status: 403 });
      }
      void u;
      return net.fetch(pathToFileURL(filePath).toString());
    } catch (err) {
      return new Response(String(err), { status: 404 });
    }
  });
}

// ------------------------------- IPC handlers -------------------------------

/** Which keys are set + masked hints (never the raw value) + whether OS encryption is available. */
ipcMain.handle('getKeyStatus', () => keyStore.status());

/** Save a key (encrypted). Throws (rejects) if encryption is unavailable. */
ipcMain.handle('setKey', (_e, { name, value }) => {
  keyStore.setKey(name, value);
  return keyStore.status();
});

/** Remove a stored key. */
ipcMain.handle('clearKey', (_e, { name }) => {
  keyStore.clearKey(name);
  return keyStore.status();
});

/** Generate a 3D model. Returns a glbfile:// URL the renderer can load + the saved path. */
ipcMain.handle('generate3d', async (e, { model, imageDataUrl, prompt }) => {
  const falKey = keyStore.getKey('FAL');
  if (!falKey) throw new Error('No FAL key set. Open Settings and save your fal.ai key first.');

  const image = typeof imageDataUrl === 'string' && imageDataUrl ? imageDataUrl : undefined;
  const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : undefined;
  if (!image && !text) throw new Error('Provide an image or a prompt.');

  const source = image ? { kind: 'image', value: image } : { kind: 'prompt', value: text };
  const send = (msg) => e.sender.send('progress', { channel: 'generate', msg });

  const { glbUrl } = await generate({
    modelKey: model || 'tripo',
    source,
    falKey,
    onProgress: send,
  });

  const outDir = getOutputDir();
  const stem = slug(text ?? `${model || 'tripo'}`);
  const fileName = `${stem}-${Date.now()}.glb`;
  const outPath = path.join(outDir, fileName);

  const buf = await downloadToBuffer(glbUrl);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(outPath, buf);
  send(`Saved ${(buf.length / 1024).toFixed(1)} KB.`);

  return {
    path: outPath,
    fileName,
    dir: outDir,
    glbUrl: `glbfile://${encodeURIComponent(outPath)}`,
    sizeKb: Math.round(buf.length / 1024),
  };
});

/** Generate a concept reference image. Returns a data URI the renderer shows + reuses as fal input. */
ipcMain.handle('concept', async (e, { provider, prompt }) => {
  const keys = keyStore.getKeys(['GEMINI', 'OPENAI']);
  const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : undefined;
  if (!text) throw new Error('Provide a concept prompt.');
  const send = (msg) => e.sender.send('progress', { channel: 'concept', msg });

  const { buffer, provider: used } = await generateConcept({
    prompt: text,
    provider: provider || undefined,
    keys,
    onProgress: send,
  });
  return { provider: used, imageDataUrl: `data:image/png;base64,${buffer.toString('base64')}` };
});

/** Multi-model critique of the preview image. Returns one entry per attempted provider. */
ipcMain.handle('critique', async (e, { imageDataUrl, intent }) => {
  const keys = keyStore.getKeys(['GEMINI', 'OPENAI', 'ANTHROPIC']);
  if (Object.keys(keys).length === 0) {
    throw new Error('No critique provider available. Set a GEMINI, OPENAI, or ANTHROPIC key in Settings.');
  }
  if (typeof imageDataUrl !== 'string' || !imageDataUrl) throw new Error('No preview image provided.');
  const m = /^data:[^;]+;base64,(.*)$/s.exec(imageDataUrl);
  const buffer = Buffer.from(m ? m[1] : imageDataUrl, 'base64');
  const send = (msg) => e.sender.send('progress', { channel: 'critique', msg });

  const results = await critiqueAll({
    buffer,
    intent: typeof intent === 'string' ? intent : '',
    keys,
    onProgress: send,
  });
  return { results };
});

/** Current output dir + the default + HELM's models dir (offered as a quick target if it exists). */
ipcMain.handle('getOutputInfo', () => {
  const helmModels =
    '/Users/patrickpozzuto-m1/Developer/helm-marine-nav/apps/helm/public/models';
  return {
    dir: getOutputDir(),
    defaultDir: defaultOutputDir(),
    helmModelsDir: fs.existsSync(helmModels) ? helmModels : null,
  };
});

/** Open a folder picker; remember the choice. Returns the chosen dir (or current if cancelled). */
ipcMain.handle('pickOutputDir', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose where to save 3D models',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: getOutputDir(),
  });
  if (res.canceled || res.filePaths.length === 0) return { dir: getOutputDir(), changed: false };
  setOutputDir(res.filePaths[0]);
  return { dir: res.filePaths[0], changed: true };
});

/** Set the output dir to a specific path (e.g. the offered HELM models dir). */
ipcMain.handle('setOutputDir', (_e, { dir }) => {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('Invalid directory.');
  setOutputDir(dir);
  return { dir };
});

/** Reveal a saved file in Finder. */
ipcMain.handle('revealInFinder', (_e, { filePath }) => {
  if (typeof filePath === 'string' && filePath) shell.showItemInFolder(filePath);
  return true;
});

// ------------------------------- lifecycle -------------------------------

app.whenReady().then(() => {
  registerGlbProtocol();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
