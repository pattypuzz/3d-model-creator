/**
 * preload — the ONLY bridge between the isolated renderer and the main process.
 *
 * Exposes a small, explicit `window.gen3d` API via contextBridge. No node globals, no ipcRenderer,
 * and no key material ever leak into the page. Every method is a thin wrapper over an IPC call whose
 * handler lives in main.js.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gen3d', {
  // Semantic editor: immutable project revisions and explicitly chosen local exports.
  morphivList: () => ipcRenderer.invoke('morphiv:list'),
  morphivCreate: metadata => ipcRenderer.invoke('morphiv:create', metadata),
  morphivOpen: id => ipcRenderer.invoke('morphiv:open', id),
  morphivOpenArchive: () => ipcRenderer.invoke('morphiv:open-archive'),
  morphivImport: request => ipcRenderer.invoke('morphiv:import', request),
  morphivAddLibrary: request => ipcRenderer.invoke('morphiv:add-library', request),
  morphivAddAsset: request => ipcRenderer.invoke('morphiv:add-asset', request),
  morphivGenerate: request => ipcRenderer.invoke('morphiv:generate', request),
  morphivApply: request => ipcRenderer.invoke('morphiv:apply', request),
  morphivApplyPlan: request => ipcRenderer.invoke('morphiv:apply-plan', request),
  morphivTranslateRoots: request => ipcRenderer.invoke('morphiv:translate-roots', request),
  morphivRevise: request => ipcRenderer.invoke('morphiv:revise', request),
  morphivUndo: request => ipcRenderer.invoke('morphiv:undo', request),
  morphivRedo: request => ipcRenderer.invoke('morphiv:redo', request),
  morphivSave: request => ipcRenderer.invoke('morphiv:save', request),
  morphivExport: request => ipcRenderer.invoke('morphiv:export', request),
  // Local versioned plant workflow: sources selected via dialog, managed IDs for all later operations.
  plantImport: (metadata) => ipcRenderer.invoke('plant:import', metadata),
  plantList: () => ipcRenderer.invoke('plant:list'),
  plantCapabilities: () => ipcRenderer.invoke('plant:capabilities'),
  openRuntimeFolder: () => ipcRenderer.invoke('plant:open-runtime-folder'),
  plantCreateCutout: request => ipcRenderer.invoke('plant:create-cutout', request),
  plantCreateCancel: () => ipcRenderer.invoke('plant:create-cancel'),
  catalogList: (options) => ipcRenderer.invoke('catalog:list', options),
  catalogImport: (slug, assetIds) => ipcRenderer.invoke('catalog:import', { slug, assetIds }),
  plantReadVersion: (assetId, versionId) => ipcRenderer.invoke('plant:read-version', { assetId, versionId }),
  plantAiCandidate: (assetId, parentVersionId, recipe, jobId, materialIndex) => ipcRenderer.invoke('plant:ai-candidate', { assetId, parentVersionId, recipe, jobId, materialIndex }),
  plantJobStatus: (jobId) => ipcRenderer.invoke('plant:job-status', { jobId }),
  plantCancel: (jobId) => ipcRenderer.invoke('plant:cancel', { jobId }),
  plantExport: (assetId, cutout) => ipcRenderer.invoke('plant:export', { assetId, cutout }),
  plantPbrInventory: (assetId, versionId) => ipcRenderer.invoke('plant:pbr-inventory', { assetId, versionId }),
  plantPbrCandidate: (assetId, parentVersionId, recipe) => ipcRenderer.invoke('plant:pbr-candidate', { assetId, parentVersionId, recipe }),
  plantPbrAttach: (assetId, parentVersionId, recipe) => ipcRenderer.invoke('plant:pbr-attach', { assetId, parentVersionId, recipe }),
  plantMaterialCandidate: (assetId, parentVersionId, recipe) =>
    ipcRenderer.invoke('plant:material-candidate', { assetId, parentVersionId, recipe }),
  plantBaseAudit: (assetId,versionId) => ipcRenderer.invoke('plant:base-audit',{assetId,versionId}),
  plantBaseClean: (assetId,versionId,polygons) => ipcRenderer.invoke('plant:base-clean',{assetId,versionId,polygons}),
  plantDecision: (assetId, versionId, action, plantOnlyBaseConfirmed, reviewedBackgrounds) => ipcRenderer.invoke('plant:decision', { assetId, versionId, action, plantOnlyBaseConfirmed, reviewedBackgrounds }),

  animationList: assetId => ipcRenderer.invoke('animation:list',{assetId}),
  animationGenerate:(assetId,mode,options)=>ipcRenderer.invoke('animation:generate',{assetId,mode,options}),
  animationRead:jobId=>ipcRenderer.invoke('animation:read',{jobId}),
  animationReview:(jobId,decision)=>ipcRenderer.invoke('animation:review',{jobId,decision}),
  animationExport:(jobId,format)=>ipcRenderer.invoke('animation:export',{jobId,format}),
  growthList: () => ipcRenderer.invoke('growth:list'),
  growthImportPhotos: assetId => ipcRenderer.invoke('growth:import-photos', {assetId}),
  growthReadPhoto: (jobId,sha256) => ipcRenderer.invoke('growth:read-photo', {jobId,sha256}),
  growthReadPendingPhoto: (assetId,photoManifest,sha256) => ipcRenderer.invoke('growth:read-pending-photo', {assetId,photoManifest,sha256}),
  growthAppearanceReview: (jobId,key,photoSha256,decision,notes) => ipcRenderer.invoke('growth:appearance-review',{jobId,key,photoSha256,decision,notes}),
  growthGenerate: (assetId,youngAssetId,componentProfile,photoManifest,seedGrownIris=false) => ipcRenderer.invoke('growth:generate', {assetId,youngAssetId,componentProfile,photoManifest,seedGrownIris}),
  growthRead: (jobId,key,includePreview=false) => ipcRenderer.invoke('growth:read', {jobId,key,includePreview}),
  growthAnalyzeMetal: (baselineJobId,candidateJobId,key) => ipcRenderer.invoke('growth:analyze-metal', {baselineJobId,candidateJobId,key}),
  growthFitCapabilities: () => ipcRenderer.invoke('growth-fit:capabilities'),
  growthFitChooseInput: () => ipcRenderer.invoke('growth-fit:choose-input'),
  growthFitRun: (inputPath,provenance) => ipcRenderer.invoke('growth-fit:run',{inputPath,provenance}),
  growthFitStatus: () => ipcRenderer.invoke('growth-fit:status'),
  growthFitCancel: () => ipcRenderer.invoke('growth-fit:cancel'),
  growthFitReveal: jobId => ipcRenderer.invoke('growth-fit:reveal',{jobId}),
  growthFitPreview: jobId => ipcRenderer.invoke('growth-fit:preview',{jobId}),
  growthReview: (jobId,key,decision) => ipcRenderer.invoke('growth:review', {jobId,key,decision}),
  growthExport: (jobId,key) => ipcRenderer.invoke('growth:export', {jobId,key}),
  growthPrototype: jobId => ipcRenderer.invoke('growth:prototype',{jobId}),
  growthArList: (jobId,key) => ipcRenderer.invoke('growth:ar-list',{jobId,key}),
  growthArOptions: (jobId,key) => ipcRenderer.invoke('growth:ar-options',{jobId,key}),
  growthArCreate: (jobId,key,recipe) => ipcRenderer.invoke('growth:ar-create',{jobId,key,recipe}),
  growthArLodView: (jobId,key,derivativeId,angle) => ipcRenderer.invoke('growth:ar-lod-view',{jobId,key,derivativeId,angle}),
  growthArRead: (jobId,key,derivativeId) => ipcRenderer.invoke('growth:ar-read',{jobId,key,derivativeId}),
  growthArReview: (jobId,key,derivativeId,decision) => ipcRenderer.invoke('growth:ar-review',{jobId,key,derivativeId,decision}),
  growthArExport: (jobId,key,derivativeId) => ipcRenderer.invoke('growth:ar-export',{jobId,key,derivativeId}),
  growthVisualList: (jobId,key) => ipcRenderer.invoke('growth:visual-list',{jobId,key}),
  growthVisualCreate: (jobId,key) => ipcRenderer.invoke('growth:visual-create',{jobId,key}),
  growthVisualRead: (jobId,key,derivativeId,artifactName) => ipcRenderer.invoke('growth:visual-read',{jobId,key,derivativeId,artifactName}),
  growthVisualReview: (jobId,key,derivativeId,kind,decision) => ipcRenderer.invoke('growth:visual-review',{jobId,key,derivativeId,kind,decision}),
  growthVisualExport: (jobId,key,derivativeId,kind) => ipcRenderer.invoke('growth:visual-export',{jobId,key,derivativeId,kind}),
  captureCapabilities: () => ipcRenderer.invoke('capture:capabilities'),
  captureChooseInput: () => ipcRenderer.invoke('capture:choose-input'),
  captureRun: (inputPath,provenance) => ipcRenderer.invoke('capture:run',{inputPath,provenance}),
  captureStatus: () => ipcRenderer.invoke('capture:status'),
  captureCancel: () => ipcRenderer.invoke('capture:cancel'),
  captureReveal: jobId => ipcRenderer.invoke('capture:reveal',{jobId}),

  // --- keys (Settings screen) ---
  getKeyStatus: () => ipcRenderer.invoke('getKeyStatus'),
  setKey: (name, value) => ipcRenderer.invoke('setKey', { name, value }),
  setSessionKey: (name, value) => ipcRenderer.invoke('setSessionKey', { name, value }),
  clearKey: (name) => ipcRenderer.invoke('clearKey', { name }),

  // --- pipeline ---
  generate3d: ({ model, imageDataUrl, prompt, keepRaw }) =>
    ipcRenderer.invoke('generate3d', { model, imageDataUrl, prompt, keepRaw }),
  readGlbBytes: (filePath) => ipcRenderer.invoke('readGlbBytes', { filePath }),
  concept: ({ provider, prompt }) => ipcRenderer.invoke('concept', { provider, prompt }),
  critique: ({ imageDataUrl, intent }) => ipcRenderer.invoke('critique', { imageDataUrl, intent }),

  // --- output folder ---
  getOutputInfo: () => ipcRenderer.invoke('getOutputInfo'),
  pickOutputDir: () => ipcRenderer.invoke('pickOutputDir'),
  setOutputDir: (dir) => ipcRenderer.invoke('setOutputDir', { dir }),
  revealInFinder: (filePath) => ipcRenderer.invoke('revealInFinder', { filePath }),

  // --- update check (main -> renderer; download link only, app is unsigned) ---
  openExternal: (url) => ipcRenderer.invoke('openExternal', url),
  onUpdateAvailable: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('update-available', handler);
    return () => ipcRenderer.removeListener('update-available', handler);
  },

  // --- library ---
  listModels: () => ipcRenderer.invoke('listModels'),
  revealModel: (filePath) => ipcRenderer.invoke('revealModel', { filePath }),
  deleteModel: (filePath) => ipcRenderer.invoke('deleteModel', { filePath }),
  // Write USDZ bytes (made in the renderer via three's USDZExporter) next to the GLB. Returns the path.
  saveUsdz: (bytes, glbPath) => ipcRenderer.invoke('saveUsdz', { bytes, glbPath }),
  // Live folder-watch notification (main -> renderer). Fires when the output folder changes on disk
  // (including from outside the app). Returns an unsubscribe fn.
  onModelsChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('models-changed', handler);
    return () => ipcRenderer.removeListener('models-changed', handler);
  },

  // --- progress stream (main -> renderer) ---
  // Returns an unsubscribe fn. Listener gets { channel, msg }.
  onProgress: (listener) => {
    const handler = (_e, payload) => listener(payload);
    ipcRenderer.on('progress', handler);
    return () => ipcRenderer.removeListener('progress', handler);
  },
});
