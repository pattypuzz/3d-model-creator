/**
 * Electron main process for "3D Model Creator".
 *
 * Holds ALL network logic + ALL keys. The renderer never sees a key and never makes a direct API
 * call — it talks only through the contextBridge in preload.js, which forwards to the IPC handlers
 * below. Keys are decrypted from the macOS Keychain (lib/keyStore.js) only at call time.
 *
 * Window security: contextIsolation: true, nodeIntegration: false, sandbox-friendly preload.
 */
const { app, BrowserWindow, ipcMain, dialog, shell, net } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID, createHash } = require('node:crypto');

const keyStore = require('./lib/keyStore.js');
const { recoverableProvider } = require('./lib/falClient.js');
const { createRodinProvider, recoverableGeneration } = require('./lib/morphivGeneration.js');
const { publishGeneratedFile } = require('./lib/generatedModelSave.js');
const { generatedModelName, requestedDimensions } = require('./lib/generationDimensions.js');
const { generateConcept } = require('./lib/concept.js');
const { critiqueAll } = require('./lib/critique.js');
const library = require('./lib/library.js');
const { PlantWorkspace, inspectPbr } = require('./lib/plantEnhancement.js');
const catalogHub = require('./lib/catalogHub.js');
const { runAi, getJobStatus, cancelJob, runExclusive, shutdownJobs, capabilities } = require('./lib/plantAi.js');
const { exportAccepted } = require('./lib/plantExport.js');
const { GrowthWorkspace } = require('./lib/growthWorkspace.js');
const { componentProfileForHash, seedGrownIrisEligible } = require('./lib/plantGrowth.js');
const { hasDirectMaplePbrParent, maplePbrOriginal } = require('./lib/mapleGrowthSource.js');
let growthWorkspace;
let growthVisualWorkspace;
let growthController;
function getGrowthWorkspace() {
  growthWorkspace ||= new GrowthWorkspace(path.join(app.getPath('userData'), 'plant-growth'));
  return growthWorkspace;
}

function getGrowthVisualWorkspace() {
  growthVisualWorkspace ||= new (require('./lib/growthVisualWorkspace').GrowthVisualWorkspace)(getGrowthWorkspace());
  return growthVisualWorkspace;
}

let plantWorkspace;
function getPlantWorkspace() {
  plantWorkspace ||= new PlantWorkspace(path.join(app.getPath('userData'), 'plant-enhancement'));
  return plantWorkspace;
}
const { isNewer } = require('./lib/version.js');

// Exact delivery compiler. Lossy changes require asset-specific visual review.
let deliveryModule;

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

// ------------------------------- output-folder watcher -------------------------------
// Keep the Library live: watch the ACTIVE output dir and notify the renderer ('models-changed') on
// any change, so models added from OUTSIDE the app (e.g. a CLI run) appear without a manual Refresh.
let _watcher = null;
// Debounce a burst of fs.watch events into a single notification (~300 ms after the last event).
const notifyModelsChanged = library.debounce(() => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('models-changed');
  }
}, 300);

/** Stop the current watcher (if any). Safe to call repeatedly. */
function stopWatchingOutput() {
  if (_watcher) {
    try {
      _watcher.close();
    } catch {
      /* ignore */
    }
    _watcher = null;
  }
  notifyModelsChanged.cancel();
}

/**
 * (Re)point the watcher at the active output dir. Ensures the dir exists first (so the very first
 * generation still triggers), closes any previous watcher to avoid leaks, and wraps fs.watch in
 * try/catch (it can throw or be flaky) — log-and-continue on failure.
 */
function startWatchingOutput() {
  stopWatchingOutput();
  const dir = getOutputDir();
  try {
    fs.mkdirSync(dir, { recursive: true }); // create it so the first write is inside a watched dir
  } catch (err) {
    console.warn('[watch] could not create output dir:', err && err.message ? err.message : err);
  }
  try {
    _watcher = fs.watch(dir, { persistent: false }, () => notifyModelsChanged());
    _watcher.on('error', (err) => {
      console.warn('[watch] watcher error:', err && err.message ? err.message : err);
      stopWatchingOutput();
    });
  } catch (err) {
    console.warn('[watch] fs.watch failed (continuing without live updates):', err && err.message ? err.message : err);
    _watcher = null;
  }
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
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Open external links (e.g. a "show in finder" link) in the OS, never in-window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());

  // Start the live folder-watcher once the page is loaded (so the first 'models-changed' lands).
  mainWindow.webContents.once('did-finish-load', () => startWatchingOutput());

  mainWindow.on('closed', () => {
    stopWatchingOutput();
    mainWindow = null;
  });
}

// ------------------------------- IPC handlers -------------------------------

// Plant enhancement sources are chosen through a system dialog; subsequent calls use managed IDs.
ipcMain.handle('plant:import', async (_event, metadata = {}) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import plant assets',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Plant cutouts and models', extensions: ['png', 'jpg', 'jpeg', 'webp', 'glb', 'usdz'] }],
  });
  if (result.canceled) return [];
  const imported = [];
  for (const filePath of result.filePaths) {
    try {
      const asset = await getPlantWorkspace().importAsset(filePath, result.filePaths.length === 1 ? metadata : {});
      imported.push({ asset });
    } catch (error) {
      imported.push({ name: path.basename(filePath), error: error instanceof Error ? error.message : 'Import failed.' });
    }
  }
  return imported;
});
ipcMain.handle('plant:list', async () => {
  const workspace=getPlantWorkspace(), assets=await workspace.list();
  for(const asset of assets) {
    const version=asset.versions?.find(v=>v.versionId===asset.acceptedVersionId);
    asset.growthComponentProfile=componentProfileForHash(version?.sha256);
    asset.growthSeedScenarioEligible=seedGrownIrisEligible(asset,version?.sha256);
    if(!asset.growthComponentProfile&&hasDirectMaplePbrParent(asset,version)) {
      try {
        const {bytes}=await workspace.readVersion(asset.assetId,version.versionId);
        if(await maplePbrOriginal(workspace,asset,version,bytes))asset.growthComponentProfile='japanese-laceleaf-maple';
      } catch { /* An unavailable or changed version cannot use the calibrated profile. */ }
    }
  }
  return assets;
});
ipcMain.handle('plant:capabilities', () => capabilities());
ipcMain.handle('plant:open-runtime-folder', async () => {
  const directory = require('./lib/localRuntimes').runtimeRoot();
  await fsp.mkdir(directory, { recursive: true });
  const error = await shell.openPath(directory);
  if (error) throw new Error('Could not open the local runtime folder.');
});
let createCutoutController;
ipcMain.handle('plant:create-cutout', async (_event, request) => {
  if (createCutoutController) throw new Error('A new cutout is already being generated.');
  const controller = new AbortController();
  createCutoutController = controller;
  try {
    return await runExclusive(() => require('./lib/plantCreate').createPlant(getPlantWorkspace(),request,{signal:controller.signal}));
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Plant creation canceled.');
    throw error;
  } finally { createCutoutController = null; }
});
ipcMain.handle('plant:create-cancel', () => { createCutoutController?.abort(); });
// The internal catalog client uses only the clean playground hub and authorized copied asset buckets.
ipcMain.handle('catalog:list', (_event, options) => catalogHub.listPlants(options));
ipcMain.handle('catalog:import', async (_event, { slug, assetIds }) => {
  if (!Array.isArray(assetIds) || !assetIds.length || assetIds.length > 10 || new Set(assetIds).size !== assetIds.length) throw new Error('Choose up to ten exact catalog asset variants.');
  const results = [];
  for (const assetId of assetIds) {
    try {
      const source = await catalogHub.readCatalogAsset(slug, assetId);
      const asset = await getPlantWorkspace().importBytes(source, source.metadata);
      results.push({ asset });
    } catch (error) {
      results.push({ assetId, error: error instanceof Error ? error.message : 'Import failed.' });
    }
  }
  return results;
});

ipcMain.handle('plant:read-version', async (_event, { assetId, versionId }) => {
  const { bytes, version } = await getPlantWorkspace().readVersion(assetId, versionId);
  return { bytes, version };
});

// Morphiv authoring keeps source files and all accepted semantic revisions local.
// The renderer supplies IDs and typed operations, and never chooses a storage path.
let morphivModule, morphivWorkspace;
async function getMorphivWorkspace() {
  morphivModule ||= import('./lib/morphivWorkspace.mjs');
  const { MorphivWorkspace } = await morphivModule;
  morphivWorkspace ||= new MorphivWorkspace(path.join(app.getPath('userData'), 'morphiv-workspace'));
  return morphivWorkspace;
}
async function chooseMorphivFolder(title) {
  const selection = await dialog.showOpenDialog(mainWindow, { title, properties: ['openDirectory','createDirectory'] });
  return selection.canceled ? null : selection.filePaths[0];
}
ipcMain.handle('morphiv:list', async () => (await getMorphivWorkspace()).list());
ipcMain.handle('morphiv:create', async (_event, metadata) => (await getMorphivWorkspace()).create(metadata));
ipcMain.handle('morphiv:open', async (_event, id) => (await getMorphivWorkspace()).open(id));
ipcMain.handle('morphiv:open-archive', async () => {
  const directory = await chooseMorphivFolder('Open a Morphiv archive folder');
  return directory ? (await getMorphivWorkspace()).importArchive(directory) : null;
});
ipcMain.handle('morphiv:import', async (_event, { id, expectedRevision }) => {
  const selection = await dialog.showOpenDialog(mainWindow, { title: 'Import an editable GLB', properties: ['openFile'], filters: [{ name: 'Embedded glTF model', extensions: ['glb'] }] });
  if (selection.canceled) return null;
  const workspace = await getMorphivWorkspace();
  const { readModelFile } = await morphivModule;
  const file = selection.filePaths[0];
  return workspace.add(id, expectedRevision, await readModelFile(file), { name: path.basename(file, '.glb'), provenance: { origin: 'local-import', filename: path.basename(file) } });
});
ipcMain.handle('morphiv:add-library', async (_event, { id, expectedRevision, filePath }) => {
  const real = await library.resolveLibraryFile(getOutputDir(), filePath);
  const workspace = await getMorphivWorkspace();
  const { readModelFile } = await morphivModule;
  return workspace.add(id, expectedRevision, await readModelFile(real), { name: path.basename(real, '.glb'), provenance: { origin: 'local-library', filename: path.basename(real) } });
});
ipcMain.handle('morphiv:add-asset', async (_event, { id, expectedRevision, assetId, versionId }) => {
  const managed = getPlantWorkspace();
  const { manifest } = await managed.load(assetId);
  const { bytes, version } = await managed.readVersion(assetId, versionId);
  if (!version.fileName.endsWith('.glb')) throw new Error('Choose an imported GLB model.');
  const provenance = { origin: 'managed-catalog-or-local', assetId, versionId, versionSHA256: version.sha256 };
  for (const key of ['catalogAssetId','catalogRecordId','plantName','botanicalName','cultivar','category','catalogDescription']) {
    if (typeof manifest[key] === 'string' && manifest[key]) provenance[key] = manifest[key].slice(0, 4096);
  }
  if (typeof manifest.provenance?.license === 'string') provenance.license = manifest.provenance.license.slice(0,4096);
  if (manifest.botanicalName) provenance.objectKind = 'plant';
  else if (typeof manifest.category === 'string' && /hardscape|paver|stone|patio/i.test(manifest.category)) provenance.objectKind = 'hardscape';
  // The catalog label remains provenance. An edited model does not inherit a botanical approval.
  provenance.identityReview = 'source-identity-review-required';
  return (await getMorphivWorkspace()).add(id, expectedRevision, bytes, { name: String(manifest.plantName || manifest.name || version.fileName).slice(0,512), provenance });
});
let morphivGenerationActive = false;
async function confirmGenerationRecovery({ requestId, failure }) {
  const options = { type:'warning', buttons:['Cancel','Retry download'], defaultId:0, cancelId:0,
    message:'Retry the saved provider result?',
    detail:`Request ${requestId} needs recovery. ${failure}\n\nRetry downloads the same paid request without submitting a new one.` };
  const decision = mainWindow && !mainWindow.isDestroyed() ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
  return decision.response === 1;
}
ipcMain.handle('morphiv:generate', async (event, { id, expectedRevision, prompt }) => {
  if (morphivGenerationActive) throw new Error('A model is already being generated.');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) throw new Error('Enter a model description up to 4,000 characters.');
  const falKey = keyStore.getKey('FAL');
  if (!falKey) throw new Error('Save your fal.ai key in Settings before generating a model.');
  morphivGenerationActive = true;
  try {
    const workspace = await getMorphivWorkspace();
    await workspace.current(id, expectedRevision);
    const description = prompt.trim();
    const dimensions = requestedDimensions(description);
    return await recoverableGeneration({
      root: path.join(app.getPath('userData'), 'morphiv-generation-jobs'),
      projectId: id, revision: expectedRevision, prompt: description, provider: createRodinProvider(falKey),
      confirmRecovery: confirmGenerationRecovery,
      progress: msg => { if (!event.sender.isDestroyed()) event.sender.send('progress', { channel: 'morphiv', msg }); },
      add: async (bytes, job) => {
        const state = await workspace.open(id);
        const alreadyAdded = state.document.sources.find(source => source.provenance?.generationJobId === job.jobId && source.sha256 === job.modelSHA256);
        if (alreadyAdded) return state;
        return workspace.add(id, expectedRevision, bytes, {
          name: generatedModelName(description),
          fitDimensions: dimensions,
          provenance: { origin: 'ai-generation', provider: 'fal-rodin', prompt: description, review: 'generated-candidate-unreviewed', generationJobId: job.jobId, providerRequestId: job.requestId, originalSHA256: job.modelSHA256,
            ...(dimensions && { requestedDimensionsM: dimensions.join(','), dimensionalFit: 'explicit-requested-grounded-bounds' }) },
        });
      },
    });
  } finally { morphivGenerationActive = false; }
});
ipcMain.handle('morphiv:apply', async (_event, { id, expectedRevision, operation }) => (await getMorphivWorkspace()).apply(id, expectedRevision, operation));
ipcMain.handle('morphiv:apply-plan', async (_event, { id, expectedRevision, operations }) => (await getMorphivWorkspace()).applyPlan(id, expectedRevision, operations));
ipcMain.handle('morphiv:translate-roots', async (_event, { id, expectedRevision, operations }) => (await getMorphivWorkspace()).applyRootTranslations(id, expectedRevision, operations));
ipcMain.handle('morphiv:revise', async (_event, { id, expectedRevision, metadata }) => (await getMorphivWorkspace()).revise(id, expectedRevision, metadata));
ipcMain.handle('morphiv:undo', async (_event, { id, expectedRevision }) => (await getMorphivWorkspace()).moveHistory(id, expectedRevision, -1));
ipcMain.handle('morphiv:redo', async (_event, { id, expectedRevision }) => (await getMorphivWorkspace()).moveHistory(id, expectedRevision, 1));
ipcMain.handle('morphiv:save', async (_event, { id, expectedRevision }) => {
  const parent = await chooseMorphivFolder('Save the editable Morphiv master');
  if (!parent) return null;
  const workspace = await getMorphivWorkspace();
  const current = await workspace.current(id, expectedRevision);
  const directory = path.join(parent, `${slug(current.document.name).slice(0,80) || 'model'}-${randomUUID().slice(0,8)}.morphiv`);
  return workspace.save(id, expectedRevision, directory);
});
ipcMain.handle('morphiv:export', async (_event, { id, expectedRevision, format, pngBytes }) => {
  const parent = await chooseMorphivFolder('Choose a model export folder');
  if (!parent) return null;
  const snapshot = await (await getMorphivWorkspace()).snapshot(id, expectedRevision);
  const { exportMorphiv } = await import('./lib/morphivExport.mjs');
  const exportModel = () => exportMorphiv(snapshot, parent, format, pngBytes);
  return format === 'usdz' ? runExclusive(exportModel) : exportModel();
});
ipcMain.handle('plant:material-candidate', (_event, { assetId, parentVersionId, recipe }) =>
  getPlantWorkspace().createMaterialCandidate(assetId, parentVersionId, recipe));
ipcMain.handle('plant:pbr-inventory', async (_event, { assetId, versionId }) => {
  const { bytes } = await getPlantWorkspace().readVersion(assetId, versionId);
  return inspectPbr(bytes);
});
ipcMain.handle('plant:pbr-candidate', (_event, { assetId, parentVersionId, recipe }) =>
  runExclusive(() => getPlantWorkspace().createPbrCandidate(assetId, parentVersionId, recipe)));
ipcMain.handle('plant:pbr-attach', async (_event, { assetId, parentVersionId, recipe }) => {
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a local texture map', properties: ['openFile'],
    filters: [{ name: 'Texture map', extensions: ['png', 'jpg', 'jpeg'] }]
  });
  if (selection.canceled) return null;
  const file = await fsp.realpath(selection.filePaths[0]);
  const info = await fsp.stat(file);
  if (!info.isFile() || info.size > 128 * 1024 * 1024) throw new Error('Select a texture under 128 MB.');
  const bytes = await fsp.readFile(file);
  return runExclusive(() => getPlantWorkspace().createPbrMapCandidate(assetId, parentVersionId, recipe, bytes));
});

ipcMain.handle('plant:ai-candidate', (_event, { assetId, parentVersionId, recipe, jobId, materialIndex }) =>
  runAi(getPlantWorkspace(), assetId, parentVersionId, recipe, jobId, materialIndex));
ipcMain.handle('plant:job-status', (_event, { jobId }) => getJobStatus(getPlantWorkspace(), jobId));
ipcMain.handle('plant:cancel', (_event, { jobId }) => cancelJob(jobId));
ipcMain.handle('plant:export', async (_event, { assetId, cutout }) => {
  const workspace = getPlantWorkspace();
  const { manifest } = await workspace.load(assetId);
  const selection = await dialog.showOpenDialog(mainWindow, { title: 'Choose export folder', properties: ['openDirectory', 'createDirectory'] });
  if (selection.canceled) return { canceled: true };
  const referenceUsdzPath = await workspace.readArReference(assetId);
  const accepted = manifest.versions.find(version => version.versionId === manifest.acceptedVersionId);
  return runExclusive(() => exportAccepted(workspace, assetId, selection.filePaths[0], { includeUsdz: Boolean((referenceUsdzPath || manifest.provenance?.arSourceUri || manifest.provenance?.arReferenceError) && accepted?.fileName.endsWith('.glb')), referenceUsdzPath, cutout }));
});
let animationWorkspace;
function getAnimationWorkspace(){
  animationWorkspace ||= new (require('./lib/animationWorkspace').AnimationWorkspace)(path.join(app.getPath('userData'),'plant-animation'));
  return animationWorkspace;
}
ipcMain.handle('animation:list',(_event,{assetId})=>getAnimationWorkspace().list(assetId));
ipcMain.handle('animation:generate',(_event,{assetId,mode,options})=>runExclusive(()=>getAnimationWorkspace().generate(getPlantWorkspace(),assetId,mode,options)));
ipcMain.handle('animation:read',(_event,{jobId})=>getAnimationWorkspace().read(getPlantWorkspace(),jobId));
ipcMain.handle('animation:review',(_event,{jobId,decision})=>runExclusive(()=>getAnimationWorkspace().review(getPlantWorkspace(),jobId,decision)));
ipcMain.handle('animation:export',async(_event,{jobId,format})=>{
  const selection=await dialog.showOpenDialog(mainWindow,{title:'Choose animation export folder',properties:['openDirectory','createDirectory']});
  if(selection.canceled)return {canceled:true};
  return runExclusive(()=>getAnimationWorkspace().export(getPlantWorkspace(),jobId,format,selection.filePaths[0]));
});
ipcMain.handle('growth:list', () => getGrowthWorkspace().list());
ipcMain.handle('growth:import-photos', async (_event, {assetId}) => {
  const selection=await dialog.showOpenDialog(mainWindow,{title:'Import age photo reference manifest',properties:['openFile'],filters:[{name:'Reference manifest',extensions:['json']}]});
  if(selection.canceled)return {canceled:true};
  return getGrowthWorkspace().importPhotos(getPlantWorkspace(),assetId,selection.filePaths[0]);
});
ipcMain.handle('growth:read-photo', (_event, {jobId,sha256}) => getGrowthWorkspace().readPhoto(jobId,sha256));
ipcMain.handle('growth:read-pending-photo', (_event, {assetId,photoManifest,sha256}) => getGrowthWorkspace().readPendingPhoto(getPlantWorkspace(),assetId,photoManifest,sha256));
ipcMain.handle('growth:appearance-review', (_event, {jobId,key,photoSha256,decision,notes}) => getGrowthWorkspace().reviewAppearance(jobId,key,photoSha256,decision,notes,getPlantWorkspace()));
ipcMain.handle('growth:generate', async (_event, {assetId,youngAssetId,componentProfile,photoManifest,seedGrownIris}) => {
  if (growthController) throw new Error('A growth generation job is already active.');
  const controller=new AbortController();
  growthController=controller;
  try {return await runExclusive(() => getGrowthWorkspace().generate(getPlantWorkspace(),assetId,{signal:controller.signal,youngAssetId,componentProfile,photoManifest,seedGrownIris}));}
  finally {growthController=null;}
});
ipcMain.handle('growth:read', (_event, {jobId,key,includePreview}) => getGrowthWorkspace().read(jobId,key,getPlantWorkspace(),includePreview===true));
ipcMain.handle('growth:analyze-metal', (_event, {baselineJobId,candidateJobId,key}) =>
  runExclusive(() => require('./lib/growthAnalysis').analyzeGrowthStages(getGrowthWorkspace(),getPlantWorkspace(),path.join(app.getPath('userData'),'plant-analysis'),baselineJobId,candidateJobId,key)));
let growthPhotoFit;
function getGrowthPhotoFit(){
  return growthPhotoFit ||= new (require('./lib/growthPhotoFit').GrowthPhotoFit)(path.join(app.getPath('userData'),'plant-photo-fit'));
}
ipcMain.handle('growth-fit:capabilities',()=>getGrowthPhotoFit().capabilities());
ipcMain.handle('growth-fit:choose-input',async()=>{
  const result=await dialog.showOpenDialog(mainWindow,{title:'Choose a prepared source and reference bundle',properties:['openDirectory']});
  return result.canceled?{canceled:true}:getGrowthPhotoFit().select(result.filePaths[0]);
});
ipcMain.handle('growth-fit:run',(_event,{inputPath,provenance})=>getGrowthPhotoFit().run(inputPath,provenance,runExclusive));
ipcMain.handle('growth-fit:status',()=>getGrowthPhotoFit().status());
ipcMain.handle('growth-fit:cancel',()=>getGrowthPhotoFit().cancel());
ipcMain.handle('growth-fit:reveal',async(_event,{jobId})=>shell.showItemInFolder(await getGrowthPhotoFit().reveal(jobId)));
ipcMain.handle('growth-fit:preview',(_event,{jobId})=>getGrowthPhotoFit().preview(jobId));
ipcMain.handle('growth:review', (_event, {jobId,key,decision}) => getGrowthWorkspace().review(jobId,key,decision,getPlantWorkspace()));
ipcMain.handle('growth:prototype', (_event,{jobId}) =>
  runExclusive(()=>require('./lib/growthAssetPrototype').createGrowthAssetPrototype(
    getGrowthWorkspace(),getPlantWorkspace(),path.join(app.getPath('userData'),'asset-prototypes'),jobId)));

ipcMain.handle('growth:export', async (_event, {jobId,key}) => {
  const selection=await dialog.showOpenDialog(mainWindow,{title:'Choose growth stage export folder',properties:['openDirectory','createDirectory']});
  if(selection.canceled)return {canceled:true};
  return getGrowthWorkspace().export(jobId,key,selection.filePaths[0],getPlantWorkspace(),{masterOnly:true});
});
ipcMain.handle('growth:ar-list', (_event, {jobId,key}) => getGrowthWorkspace().listArDerivatives(jobId,key,getPlantWorkspace()));
ipcMain.handle('growth:ar-options', async (_event, {jobId,key}) => {
  const master=await getGrowthWorkspace().approvedMaster(jobId,key,getPlantWorkspace());
  const {AR_RECIPE}=require('./lib/growthArDerivative');
  const {LOD_RECIPE,MAPLE_MASTER_SHA256}=require('./lib/growthLodDerivative');
  const options=[{recipe:AR_RECIPE,label:'Preserve geometry'}];
  if(key==='mature'&&master.stage.evidence.candidateSha256===MAPLE_MASTER_SHA256)options.push({recipe:LOD_RECIPE,label:'Moderate LOD (experimental)'});
  return options;
});
ipcMain.handle('growth:ar-create', (_event, {jobId,key,recipe}) => runExclusive(() => getGrowthWorkspace().generateArDerivative(jobId,key,getPlantWorkspace(),{recipe})));
ipcMain.handle('growth:ar-lod-view', (_event, {jobId,key,derivativeId,angle}) => getGrowthWorkspace().readArLodView(jobId,key,derivativeId,angle,getPlantWorkspace()));
ipcMain.handle('growth:ar-read', (_event, {jobId,key,derivativeId}) => getGrowthWorkspace().readArDerivative(jobId,key,derivativeId,getPlantWorkspace()));
ipcMain.handle('growth:ar-review', (_event, {jobId,key,derivativeId,decision}) => getGrowthWorkspace().reviewArDerivative(jobId,key,derivativeId,decision,getPlantWorkspace()));
ipcMain.handle('growth:ar-export', async (_event, {jobId,key,derivativeId}) => {
  const selection=await dialog.showOpenDialog(mainWindow,{title:'Choose AR version export folder',properties:['openDirectory','createDirectory']});
  if(selection.canceled)return {canceled:true};
  return getGrowthWorkspace().exportArDerivative(jobId,key,derivativeId,selection.filePaths[0],getPlantWorkspace());
});
ipcMain.handle('growth:visual-list', (_event, {jobId,key}) => getGrowthVisualWorkspace().list(jobId,key,getPlantWorkspace()));
ipcMain.handle('growth:visual-create', (_event, {jobId,key}) => runExclusive(() => getGrowthVisualWorkspace().generate(jobId,key,getPlantWorkspace())));
ipcMain.handle('growth:visual-read', (_event, {jobId,key,derivativeId,artifactName}) => getGrowthVisualWorkspace().read(jobId,key,derivativeId,artifactName,getPlantWorkspace()));
ipcMain.handle('growth:visual-review', (_event, {jobId,key,derivativeId,kind,decision}) => getGrowthVisualWorkspace().review(jobId,key,derivativeId,kind,decision,getPlantWorkspace()));
ipcMain.handle('growth:visual-export', async (_event, {jobId,key,derivativeId,kind}) => {
  const selection=await dialog.showOpenDialog(mainWindow,{title:'Choose visual export folder',properties:['openDirectory','createDirectory']});
  if(selection.canceled)return {canceled:true};
  return getGrowthVisualWorkspace().export(jobId,key,derivativeId,kind,selection.filePaths[0],getPlantWorkspace());
});
ipcMain.handle('plant:base-audit', (_event, {assetId,versionId}) => getPlantWorkspace().auditPlantBase(assetId,versionId));
ipcMain.handle('plant:base-clean', (_event, {assetId,versionId,polygons}) => runExclusive(() => getPlantWorkspace().cleanPlantBase(assetId,versionId,polygons)));
ipcMain.handle('plant:decision', (_event, { assetId, versionId, action, plantOnlyBaseConfirmed, reviewedBackgrounds }) =>
  getPlantWorkspace().decide(assetId, versionId, action, plantOnlyBaseConfirmed, reviewedBackgrounds));


/** Which keys are set, session hints, and the last explicitly checked secure storage status. */
ipcMain.handle('getKeyStatus', () => keyStore.status());

/** Save a key (encrypted). Throws (rejects) if encryption is unavailable. */
ipcMain.handle('setKey', (_e, { name, value }) => {
  keyStore.setKey(name, value);
  return keyStore.status();
});

ipcMain.handle('setSessionKey', (_e, { name, value }) => {
  keyStore.setSessionKey(name, value);
  return keyStore.status();
});

/** Remove a stored key. */
ipcMain.handle('clearKey', (_e, { name }) => {
  keyStore.clearKey(name);
  return keyStore.status();
});

/**
 * Generate a full-detail GLB and select smaller exact compression only when
 * the delivery compiler verifies it. Optionally retain the provider original.
 */
ipcMain.handle('generate3d', async (e, { model, imageDataUrl, prompt, keepRaw }) => {
  if (morphivGenerationActive) throw new Error('A model is already being generated.');
  const falKey = keyStore.getKey('FAL');
  if (!falKey) throw new Error('No FAL key set. Open Settings and save your fal.ai key first.');

  const image = typeof imageDataUrl === 'string' && imageDataUrl ? imageDataUrl : undefined;
  const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : undefined;
  if (!image && !text) throw new Error('Provide an image or a prompt.');

  const source = image ? { kind: 'image', value: image } : { kind: 'prompt', value: text };
  if (source.value.length > (image ? 48 * 1024 * 1024 : 4000)) throw new Error('Generation input exceeds the supported size.');
  const send = msg => { if (!e.sender.isDestroyed()) e.sender.send('progress', { channel: 'generate', msg }); };
  const modelKey = model || 'tripo';
  const provider = recoverableProvider(modelKey, source, falKey, send);
  const fingerprint = createHash('sha256').update(JSON.stringify(source)).digest('hex');
  morphivGenerationActive = true;
  try {
    return await recoverableGeneration({ root: path.join(app.getPath('userData'), 'legacy-generation-jobs'),
      projectId: `legacy-${modelKey}`, revision: randomUUID(), prompt: fingerprint, provider, progress: send,
      confirmRecovery: confirmGenerationRecovery,
      add: (rawBuf, job) => saveGeneratedModel(rawBuf, image ? undefined : text, modelKey, keepRaw, send, job) });
  } finally { morphivGenerationActive = false; }
});

async function saveGeneratedModel(rawBuf, text, modelKey, keepRaw, send, job) {
  send(`Downloaded full-detail model (${(rawBuf.length / 1024).toFixed(0)} KB). Checking exact compression…`);
  let outBuf = rawBuf;
  let optimized = false;
  let delivery = null;
  try {
    deliveryModule ||= import(pathToFileURL(path.join(__dirname, 'lib', 'geometryDelivery.mjs')).href);
    const { compileGeometryDelivery } = await deliveryModule;
    const result = await compileGeometryDelivery(rawBuf, { profile: 'meshopt-exact' });
    delivery = result.receipt;
    if (delivery.accepted && delivery.lossless && delivery.accessorExact && !delivery.requiresVisualGate) {
      outBuf = result.bytes;
      optimized = true;
    }
  } catch (err) {
    send('Exact compression unavailable. Saving the full-detail original.');
  }

  const outDir = getOutputDir();
  const stem = slug(text ?? modelKey);
  const fileName = `${stem}-${job.jobId}.glb`;
  const outPath = await publishGeneratedFile(outDir, fileName, Buffer.from(outBuf));

  let rawPath = null;
  if (keepRaw && optimized) {
    rawPath = await publishGeneratedFile(outDir, fileName.replace(/\.glb$/i, '.raw.glb'), Buffer.from(rawBuf));
  }
  send(`Saved ${(outBuf.length / 1024).toFixed(0)} KB${optimized ? ' (exact compression)' : ' (full-detail original)'}.`);

  // Return the GLB BYTES as a Uint8Array (structured-clone over IPC) for the renderer to parse.
  return {
    path: outPath,
    rawPath,
    fileName,
    dir: outDir,
    optimized,
    stats: null,
    delivery,
    sizeKb: Math.round(outBuf.length / 1024),
    glbBytes: new Uint8Array(outBuf), // transferred to the renderer; parsed via GLTFLoader.parse
  };
}

/** Read a saved GLB's bytes back to the renderer (for re-loading a previously saved model). */
ipcMain.handle('readGlbBytes', async (_e, { filePath }) => {
  const resolved = await library.resolveLibraryFile(getOutputDir(), filePath);
  const { readModelFile } = await import('./lib/morphivWorkspace.mjs');
  const buf = await readModelFile(resolved);
  return { glbBytes: new Uint8Array(buf), sizeKb: Math.round(buf.length / 1024) };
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
  startWatchingOutput(); // re-point the live watcher at the new folder
  return { dir: res.filePaths[0], changed: true };
});

/** Set the output dir to a specific path (e.g. the offered HELM models dir). */
ipcMain.handle('setOutputDir', (_e, { dir }) => {
  const helmModels = '/Users/patrickpozzuto-m1/Developer/helm-marine-nav/apps/helm/public/models';
  if (dir !== helmModels || !fs.existsSync(helmModels)) throw new Error('Choose an output folder using the folder picker.');
  setOutputDir(dir);
  startWatchingOutput(); // re-point the live watcher at the new folder
  return { dir };
});

/** Reveal a saved file in Finder. */
ipcMain.handle('revealInFinder', async (_e, { filePath }) => {
  shell.showItemInFolder(await library.resolveLibraryFile(getOutputDir(), filePath, { requireGlb:false }));
  return true;
});

/** Open an external https URL in the OS browser (e.g. the update download link). https-only. */
ipcMain.handle('openExternal', (_e, url) => {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
    throw new Error('Refusing to open a non-https URL.');
  }
  return shell.openExternal(url);
});

// ------------------------------- library -------------------------------
// All listing + path-guard logic lives in lib/library.js (pure + unit-tested); these handlers just
// supply the ACTIVE output dir and adapt the return shape for the renderer.

/** List the .glb models in the active output folder, newest-first (optimized + raw, raw flagged). */
ipcMain.handle('listModels', async () => {
  const dir = getOutputDir();
  const models = await library.listModels(dir);
  return { dir, models };
});

/** Reveal a library model in Finder (guarded to the active output dir). */
ipcMain.handle('revealModel', async (_e, { filePath }) => {
  const dir = getOutputDir();
  const resolved = await library.resolveLibraryFile(dir, filePath, { requireGlb: false });
  shell.showItemInFolder(resolved);
  return true;
});

/** Delete a library model. Guarded: must be a .glb inside the active output dir. */
ipcMain.handle('deleteModel', async (_e, { filePath }) => {
  const dir = getOutputDir();
  const deleted = await library.deleteModel(dir, filePath);
  return { deleted };
});

/**
 * Save USDZ bytes (produced in the renderer via three's USDZExporter) next to the GLB — same dir +
 * stem, `.usdz` extension. Guarded to the active output dir (no traversal). Keeps ALL file writes in
 * the main process, per convention. Returns the written path.
 */
ipcMain.handle('saveUsdz', async (_e, { bytes, glbPath }) => {
  const source = await library.resolveLibraryFile(getOutputDir(), glbPath);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 4 || bytes.byteLength > 256 * 1024 * 1024 ||
      Buffer.from(bytes.subarray(0,4)).readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid USDZ preview bytes.');
  const usdzPath = source.replace(/\.glb$/i, `-${randomUUID().slice(0,8)}.preview.usdz`);
  await fsp.writeFile(usdzPath, Buffer.from(bytes), { flag:'wx' });
  return { usdzPath };
});

// ------------------------------- update check -------------------------------
// The app is unsigned, so it CANNOT silently self-install on macOS — this is a version check + a
// download link only (no electron-updater). Best-effort: fails SILENTLY on any error (offline, no
// releases yet (404), rate limit) so it never blocks or log-spams launch.
const GH_RELEASES_LATEST = 'https://api.github.com/repos/pattypuzz/3d-model-creator/releases/latest';

async function checkForUpdate() {
  try {
    const res = await net.fetch(GH_RELEASES_LATEST, {
      headers: { 'User-Agent': 'helm-3d-model-creator', Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return; // 404 (no releases yet), 403 (rate limit), etc. — silent
    const data = await res.json();
    const tag = typeof data.tag_name === 'string' ? data.tag_name : '';
    if (!tag) return;
    const latest = tag.replace(/^v/i, '');
    if (!isNewer(latest, app.getVersion())) return; // up to date (or older) — nothing to show

    // Prefer the first .dmg asset's download URL; else the release page.
    let url = typeof data.html_url === 'string' ? data.html_url : '';
    if (Array.isArray(data.assets)) {
      const dmg = data.assets.find(
        (a) => a && typeof a.browser_download_url === 'string' && /\.dmg$/i.test(a.name || ''),
      );
      if (dmg) url = dmg.browser_download_url;
    }
    if (!url) return;

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-available', { version: latest, url });
    }
  } catch {
    // offline / DNS / parse error — silently ignore, never block launch
  }
}

// Native Object Capture creates separate local proposals and never updates the catalog.
const {PhotoCapture} = require('./lib/photoCapture');
let photoCapture;
const captureWorkspace = () => photoCapture ||= new PhotoCapture(path.join(app.getPath('userData'),'object-capture'));
ipcMain.handle('capture:capabilities',()=>captureWorkspace().capabilities());
ipcMain.handle('capture:choose-input',async()=>{
  const selection=await dialog.showOpenDialog(mainWindow,{title:'Choose overlapping photos of a single specimen',properties:['openDirectory']});
  return selection.canceled?{canceled:true}:captureWorkspace().select(selection.filePaths[0]);
});
ipcMain.handle('capture:run',(_event,{inputPath,provenance})=>captureWorkspace().run(inputPath,provenance,runExclusive));
ipcMain.handle('capture:status',()=>captureWorkspace().status());
ipcMain.handle('capture:cancel',()=>captureWorkspace().cancel());
ipcMain.handle('capture:reveal',async(_event,{jobId})=>shell.showItemInFolder(await captureWorkspace().reveal(jobId)));

// ------------------------------- lifecycle -------------------------------

// Use a fresh isolated profile for automated desktop workflow QA.
if (process.env.NODE_ENV === 'test' && process.env.ISCAPE_PLANT_E2E_ROOT) {
  const root = fs.realpathSync(process.env.ISCAPE_PLANT_E2E_ROOT);
  if (!path.basename(root).startsWith('ui-workflow-')) throw new Error('Invalid isolated QA profile.');
  for (const name of ['userData', 'documents']) {
    const directory = path.join(root, name);
    if (!fs.statSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) throw new Error('Invalid QA profile directory.');
    app.setPath(name, directory);
  }
}

const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) app.quit();
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(() => {
  if (!isPrimaryInstance) return;
  createWindow();
  // Kick the update check once the page has loaded (so 'update-available' has a live renderer).
  if (mainWindow) {
    mainWindow.webContents.once('did-finish-load', () => {
      checkForUpdate();
    });
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

let quitReady = false;
app.on('before-quit', event => {
  stopWatchingOutput();
  if (quitReady) return;
  event.preventDefault();
  growthController?.abort();
  growthPhotoFit?.cancel();
  photoCapture?.cancel();
  createCutoutController?.abort();
  shutdownJobs().finally(() => { quitReady = true; app.quit(); });
});
