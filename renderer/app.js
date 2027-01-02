/**
 * Renderer logic for 3D Model Creator. All networking and credentials live in the main process.
 * Three.js and its loaders are pinned npm dependencies resolved by the local import map.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { createPlantController } from './plant.js';
import { createGrowthController } from './growth.js';
import { createAnimationController } from './animation.js';
import { createMaterialStudioController } from './material-studio.js';
import { createMorphivEditor } from './morphiv-editor.js';
import { USDZExporter } from 'three/addons/exporters/USDZExporter.js';

const $ = (id) => document.getElementById(id);
const api = window.gen3d;

// ---------------------------------------------------------------- tabs
// Generate + Library live in the shared workspace (each is a side-panel; the 3D stage is shared).
// Settings is a separate full-width view.
let plantController;
let growthController;
let animationController;
let materialController;
let morphivController;
function syncCutoutStage() {
  const active = document.querySelector('.tab.active')?.dataset.tab === 'generate' && $('create-cutout-panel').open;
  $('workspace').classList.toggle('cutout-creation-active', Boolean(active));
  $('cutout-stage-empty').hidden = !active;
}
function closeCutoutStage() {
  $('create-cutout-panel').open = false;
  syncCutoutStage();
}
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  const inWorkspace = name === 'generate' || name === 'library';
  $('workspace').classList.toggle('hidden', !inWorkspace);
  $('panel-generate').classList.toggle('active', name === 'generate');
  $('panel-library').classList.toggle('active', name === 'library');
  $('view-settings').classList.toggle('active', name === 'settings');
  const isPlant = ['catalog', 'enhance', 'review'].includes(name);
  $('plant-workspace').classList.toggle('active', isPlant || name === 'growth');
  $('plant-growth').hidden = name !== 'growth';
  if (isPlant) plantController?.show(name);
  else plantController?.hide();
  if (name === 'growth') {
    for (const part of ['catalog', 'enhance', 'review']) $(`plant-${part}`).hidden = true;
    growthController?.show();
  } else growthController?.hide();
  $('view-animation').classList.toggle('active', name === 'animation');
  if (name === 'animation') animationController?.show();
  else animationController?.hide();
  $('view-material-studio').classList.toggle('active', name === 'material');
  if (name === 'material') materialController?.show();
  else materialController?.hide();
  if (name === 'morphiv') morphivController?.show();
  else morphivController?.hide();
  syncCutoutStage();
  if (inWorkspace) resize();
  if (name === 'settings') { refreshKeyStatus(); refreshPlantEngines(); }
  if (name === 'library') refreshLibrary();
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
plantController = createPlantController(api, showTab);
growthController = createGrowthController(api);
animationController = createAnimationController(api);
materialController = createMaterialStudioController(api, showTab);
morphivController = createMorphivEditor(api, showTab);
window.addEventListener('plant-open-morphiv', event => morphivController.openAsset(event.detail.assetId, event.detail.versionId));
async function refreshPlantEngines() {
  const target = $('plant-engine-status');
  try {
    const status = await api.plantCapabilities();
    const engines = [['FLUX.2 Klein 4B', status.image], ['BiRefNet', status.matte], ['Blender', status.blender],
      ['Image Python', status.imagePython], ['SwinIR detail', status.detail], ['WebP encoder', status.cwebp],
      ['USD checker', status.usdchecker], ['Swift tools', status.swiftTools], ['MLX photo fit', status.mlx]];
    target.textContent = engines.map(([name, available]) => `${name}: ${available ? (['Blender', 'WebP encoder', 'USD checker', 'Swift tools'].includes(name) ? 'installed' : 'configured') : 'setup needed'}`).join(' · ');
    $('plant-runtime-location').textContent = status.root;
  } catch (error) { target.textContent = error.message; }
}
$('plant-engine-refresh').onclick = refreshPlantEngines;
$('plant-runtime-folder').onclick = () => api.openRuntimeFolder().catch(error => { $('plant-engine-status').textContent = error.message; });

// ---------------------------------------------------------------- progress stream
api.onProgress(({ msg }) => log(msg));
function log(m) {
  $('log').textContent += m + '\n';
  $('log').scrollTop = $('log').scrollHeight;
}

// ---------------------------------------------------------------- image selection
let imageDataUri = null;
const drop = $('drop');
const fileInput = $('file');
const thumb = $('thumb');

function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  const reader = new FileReader();
  reader.onload = () => {
    imageDataUri = reader.result;
    thumb.src = imageDataUri;
    thumb.style.display = 'block';
    drop.textContent = file.name;
  };
  reader.readAsDataURL(file);
}
drop.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
['dragenter', 'dragover'].forEach((ev) =>
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add('hot');
  }),
);
['dragleave', 'drop'].forEach((ev) =>
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.remove('hot');
  }),
);
drop.addEventListener('drop', (e) => loadFile(e.dataTransfer.files[0]));

// ---------------------------------------------------------------- three.js scene
const canvas = $('view');
// preserveDrawingBuffer lets us read the canvas back for the Critique screenshot.
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1622);

const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
camera.position.set(2, 1.6, 3);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;

scene.add(new THREE.HemisphereLight(0xcfe8ff, 0x14202b, 1.1));
const keyLight = new THREE.DirectionalLight(0xffffff, 1.6);
keyLight.position.set(3, 5, 2);
scene.add(keyLight);
const grid = new THREE.GridHelper(10, 20, 0x20384a, 0x16293a);
scene.add(grid);

let current = null;
const loader = new GLTFLoader();
// Wire the meshopt decoder so the loader can read EXT_meshopt_compression / quantized geometry. Must
// be ready before parse; setMeshoptDecoder accepts the (lazily-initialized) decoder object directly.
loader.setMeshoptDecoder(MeshoptDecoder);
const draco = new DRACOLoader();
draco.setDecoderPath(new URL('../node_modules/three/examples/jsm/libs/draco/gltf/', import.meta.url).href);
loader.setDRACOLoader(draco);

/**
 * Normalize, re-ground, and frame a freshly loaded model. Called on EVERY load (generation + Library
 * re-open) since each GLB has a different center/scale. We:
 *   1. scale to a consistent ~2-unit size,
 *   2. re-ground so the model's BASE rests on the y=0 plane and it's centered in x/z (was sitting
 *      half-buried because the origin was at the bounding-box center),
 *   3. frame the camera from the bounding sphere so the whole model is in view, with the orbit target
 *      at the model's vertical mid so orbit pivots around the model (not the origin).
 */
function frameObject(obj) {
  // Step 1: scale to a normalized size first (measure raw, then apply scale).
  const rawBox = new THREE.Box3().setFromObject(obj);
  const rawSize = rawBox.getSize(new THREE.Vector3());
  const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z) || 1;
  obj.scale.setScalar(2 / maxDim);

  // Step 2: re-measure after scaling, then re-ground (base on the plane, centered in x/z).
  obj.position.set(0, 0, 0);
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  obj.position.x -= center.x; // centre horizontally
  obj.position.z -= center.z;
  obj.position.y -= box.min.y; // sit the BASE on the ground plane (y=0)

  // Step 3: frame the camera from the bounding sphere; pivot around the model's vertical mid.
  const radius = Math.max(size.x, size.y, size.z) * 0.5 || 1;
  const fov = (camera.fov * Math.PI) / 180;
  const dist = (radius / Math.sin(fov / 2)) * 1.3; // 1.3 = a little breathing room
  controls.target.set(0, size.y / 2, 0);
  camera.position.set(dist * 0.7, size.y / 2 + dist * 0.55, dist * 0.95);
  camera.near = Math.max(0.01, dist / 100);
  camera.far = dist * 100;
  camera.updateProjectionMatrix();
  controls.update();
}

/**
 * Show a GLB from raw BYTES (Uint8Array/ArrayBuffer) sent over IPC by the main process. We parse in
 * the renderer with GLTFLoader.parse — no file-path/CSP issues, and the meshopt decoder is wired.
 * @param {Uint8Array|ArrayBuffer} bytes
 */
function showModelFromBytes(bytes) {
  // GLTFLoader.parse needs an ArrayBuffer. Slice to a clean ArrayBuffer if we got a Uint8Array view.
  const arrayBuffer =
    bytes instanceof ArrayBuffer
      ? bytes
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  loader.parse(
    arrayBuffer,
    '',
    (gltf) => {
      if (current) scene.remove(current);
      current = gltf.scene;
      scene.add(current);
      frameObject(current);
      $('stageEmpty').style.display = 'none';
      log('Preview loaded.');
    },
    (err) => log('Preview parse error: ' + (err?.message || err)),
  );
}

/**
 * Convert GLB bytes → USDZ bytes via three's USDZExporter. Parses a FRESH scene (NOT the on-screen
 * `current`, which has been re-grounded/scaled/framed for the viewport) so the exported asset keeps
 * the model's original transform. USDZExporter supports MeshStandardMaterial — our Tripo/Rodin GLBs
 * are standard PBR with plain PNG textures, so no setTextureUtils is needed.
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {Promise<Uint8Array>}
 */
async function glbBytesToUsdz(bytes) {
  const ab =
    bytes instanceof ArrayBuffer
      ? bytes
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const gltf = await loader.parseAsync(ab, ''); // meshopt decoded here
  // Pinned three r160 exposes an async parse(scene, options).
  const exporter = new USDZExporter();
  const arraybuffer = await exporter.parse(gltf.scene, { quickLookCompatible: true });
  return new Uint8Array(arraybuffer);
}

function resize() {
  const r = canvas.parentElement.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return;
  renderer.setSize(r.width, r.height, false);
  camera.aspect = r.width / r.height;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

(function animate() {
  requestAnimationFrame(animate);
  if ($('workspace').classList.contains('hidden')) return;
  controls.update();
  renderer.render(scene, camera);
})();

// ---------------------------------------------------------------- generate
$('gen').addEventListener('click', async () => {
  const model = $('model').value;
  const prompt = $('prompt').value.trim();
  if (!imageDataUri && !prompt) {
    log('Provide an image or a prompt first.');
    return;
  }
  closeCutoutStage();
  const btn = $('gen');
  btn.disabled = true;
  $('log').textContent = '';
  $('saved').textContent = '';
  log(`Generating with ${model} … (this can take ~30–90s)`);
  try {
    const keepRaw = $('keepRaw') ? $('keepRaw').checked : false;
    const data = await api.generate3d({
      model,
      imageDataUrl: imageDataUri || undefined,
      prompt: prompt || undefined,
      keepRaw,
    });
    log('Done.');
    $('saved').innerHTML = '';
    const line = document.createElement('div');
    const tag = data.optimized ? 'exact compression' : 'full-detail original';
    line.textContent = `Saved ${data.fileName} (${data.sizeKb} KB, ${tag}) to:`;
    const pathEl = document.createElement('code');
    pathEl.textContent = data.path;
    $('saved').append(line, pathEl, document.createElement('br'));
    if (data.optimized && data.delivery) {
      const s = document.createElement('div');
      s.style.color = 'var(--muted)';
      s.style.fontSize = '11px';
      s.textContent = `${Math.round(data.delivery.sourceBytes / 1024)} → ${Math.round(data.delivery.candidateBytes / 1024)} KB, full detail retained.`;
      $('saved').append(s);
    }
    const reveal = document.createElement('a');
    reveal.textContent = 'Reveal in Finder';
    reveal.style.display = 'inline-block';
    reveal.style.marginTop = '6px';
    reveal.addEventListener('click', () => api.revealInFinder(data.path));
    $('saved').append(reveal);
    const edit = document.createElement('button');
    edit.className = 'ghost small';
    edit.textContent = 'Edit model';
    edit.addEventListener('click', () => morphivController.openGenerated(data, prompt));
    $('saved').append(document.createTextNode(' '), edit);
    // Preview the full-detail returned GLB, decoding exact compression when used.
    showModelFromBytes(data.glbBytes);
    selectedModelPath = data.path; // so the Library highlights the just-made model
    refreshLibrary(); // the new model appears at the top of the Library list

    // PATH 1 — auto-export USDZ next to the just-saved GLB (fail gracefully; never crash a success).
    try {
      log('Exporting a USDZ preview…');
      const usdzBytes = await glbBytesToUsdz(data.glbBytes);
      const { usdzPath } = await api.saveUsdz(usdzBytes, data.path);
      log('USDZ preview saved. Use Model Editor → Mobile AR for native verification.');
      const u = document.createElement('div');
      u.style.fontSize = '11px';
      u.style.marginTop = '4px';
      u.textContent = 'Also saved ' + usdzPath.split('/').pop() + ' (USDZ preview).';
      $('saved').append(u);
    } catch (usdzErr) {
      log('USDZ export skipped: ' + (usdzErr?.message || usdzErr));
    }
  } catch (e) {
    log('Error: ' + (e?.message || e));
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- concept
$('conceptBtn').addEventListener('click', async () => {
  const prompt = $('concept').value.trim();
  if (!prompt) {
    log('Type a concept prompt first.');
    return;
  }
  const btn = $('conceptBtn');
  btn.disabled = true;
  $('log').textContent = '';
  log('Generating concept image …');
  try {
    const provider = $('conceptProvider').value || undefined;
    const data = await api.concept({ provider, prompt });
    imageDataUri = data.imageDataUrl;
    thumb.src = imageDataUri;
    thumb.style.display = 'block';
    drop.textContent = `concept by ${data.provider} (used as input)`;
    log(`Concept ready (${data.provider}). Click "Generate 3D" to build the model.`);
  } catch (e) {
    log('Error: ' + (e?.message || e));
  } finally {
    btn.disabled = false;
  }
});

// A catalog record may prefill the local generation request. It is read again by the main process.
$('create-cutout-panel').addEventListener('toggle', syncCutoutStage);
window.addEventListener('plant-create-cutout', event => {
  showTab('generate');
  $('create-cutout-panel').open = true;
  $('create-cutout-slug').value = event.detail.slug;
  $('create-cutout-botanical').value = event.detail.botanicalName || '';
  $('create-cutout-notes').value = '';
  $('create-cutout-reference').checked = true;
  syncCutoutStage();
  $('create-cutout-status').textContent = 'Review the selected identity. Add appearance notes if needed.';
  $('create-cutout-notes').focus();
});
$('create-cutout').addEventListener('click', async () => {
  const button = $('create-cutout');
  const status = $('create-cutout-status');
  button.disabled = true;
  $('create-cutout-cancel').hidden = false;
  $('create-cutout-cancel').disabled = false;
  status.textContent = 'Generating a local plant and isolating its foreground. This can take several minutes.';
  try {
    await api.plantCreateCutout({
      catalogSlug:$('create-cutout-slug').value.trim(),
      botanicalName:$('create-cutout-botanical').value.trim(),
      notes:$('create-cutout-notes').value.trim(),
      referenceMode:$('create-cutout-reference').checked?'auto':'description',
      size:Number($('create-cutout-size').value),
    });
    status.textContent = 'New cutout ready. Verify its botanical identity and natural base in Review.';
    if (document.querySelector('.tab.active')?.dataset.tab === 'generate') showTab('review');
  } catch (error) { status.textContent = error.message || String(error); }
  finally { button.disabled = false; $('create-cutout-cancel').hidden = true; }
});
$('create-cutout-cancel').onclick = async () => {
  $('create-cutout-cancel').disabled = true;
  try { await api.plantCreateCancel(); } catch (error) { $('create-cutout-status').textContent = error.message; }
};

// ---------------------------------------------------------------- critique
function previewDataUri() {
  renderer.render(scene, camera);
  return canvas.toDataURL('image/png');
}

$('critiqueBtn').addEventListener('click', async () => {
  if ($('workspace').classList.contains('cutout-creation-active')) {
    log('Close the cutout creation panel to review the visible 3D model first.');
    return;
  }
  if (!current) {
    log('Generate or load a model first, then critique its preview.');
    return;
  }
  const intent = $('intent').value.trim();
  const btn = $('critiqueBtn');
  btn.disabled = true;
  $('critique').innerHTML =
    '<div class="card"><div class="who">working</div>Asking every available provider …</div>';
  try {
    const data = await api.critique({ imageDataUrl: previewDataUri(), intent });
    $('critique').innerHTML = '';
    for (const r of data.results || []) {
      const card = document.createElement('div');
      card.className = 'card' + (r.ok ? '' : ' err');
      const who = document.createElement('div');
      who.className = 'who';
      who.textContent = r.provider + (r.ok ? '' : ' (error)');
      const body = document.createElement('div');
      body.textContent = r.feedback; // textContent => no HTML injection
      card.append(who, body);
      $('critique').append(card);
    }
    if (!(data.results || []).length) {
      $('critique').innerHTML = '<div class="card"><div class="who">none</div>No providers available.</div>';
    }
  } catch (e) {
    $('critique').innerHTML = `<div class="card err"><div class="who">error</div></div>`;
    $('critique').querySelector('.card.err').append(document.createTextNode(e?.message || String(e)));
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- output folder
let helmModelsDir = null;
async function refreshOutputInfo() {
  const info = await api.getOutputInfo();
  $('outDir').textContent = info.dir;
  helmModelsDir = info.helmModelsDir;
  const useHelm = $('useHelm');
  if (helmModelsDir) {
    useHelm.hidden = false;
    useHelm.title = helmModelsDir;
  } else {
    useHelm.hidden = true;
  }
}
$('pickDir').addEventListener('click', async () => {
  const res = await api.pickOutputDir();
  $('outDir').textContent = res.dir;
  refreshLibrary(); // the active folder changed → reload the Library list
});
$('useHelm').addEventListener('click', async () => {
  if (!helmModelsDir) return;
  const res = await api.setOutputDir(helmModelsDir);
  $('outDir').textContent = res.dir;
  refreshLibrary(); // the active folder changed → reload the Library list
});

// ---------------------------------------------------------------- library
let selectedModelPath = null;

/** Human "relative date" for a mtime (e.g. "just now", "3h ago", "Jun 28"). */
function relativeDate(ms) {
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

async function openModel(item, itemEl) {
  try {
    document.querySelectorAll('.lib-item.selected').forEach((el) => el.classList.remove('selected'));
    if (itemEl) itemEl.classList.add('selected');
    selectedModelPath = item.path;
    $('lib-edit-model').disabled = false;
    const { glbBytes } = await api.readGlbBytes(item.path);
    showModelFromBytes(glbBytes); // reuse the shared preview (GLTFLoader.parse + MeshoptDecoder)
  } catch (e) {
    log('Could not open ' + item.name + ': ' + (e?.message || e));
  }
}

async function refreshLibrary() {
  let data;
  try {
    data = await api.listModels();
  } catch (e) {
    $('libList').textContent = 'Could not read library: ' + (e?.message || e);
    return;
  }
  $('libDir').textContent = data.dir;
  const list = $('libList');
  list.innerHTML = '';
  const models = data.models || [];
  $('lib-edit-model').disabled = !models.some(model => model.path === selectedModelPath);
  $('libEmpty').hidden = models.length > 0;

  for (const m of models) {
    const el = document.createElement('div');
    el.className = 'lib-item' + (m.path === selectedModelPath ? ' selected' : '');

    const name = document.createElement('div');
    name.className = 'lib-name';
    name.append(document.createTextNode(m.name));
    if (m.raw) {
      const badge = document.createElement('span');
      badge.className = 'raw-badge';
      badge.textContent = 'RAW';
      name.append(badge);
    }

    const meta = document.createElement('div');
    meta.className = 'lib-meta';
    meta.textContent = `${relativeDate(m.mtimeMs)} · ${m.sizeKB} KB`;

    const actions = document.createElement('div');
    actions.className = 'lib-actions';
    const revealBtn = document.createElement('button');
    revealBtn.className = 'ghost small';
    revealBtn.textContent = 'Reveal in Finder';
    revealBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      api.revealModel(m.path).catch((e) => log('Reveal failed: ' + (e?.message || e)));
    });

    // PATH 2 — per-item USDZ export. Reads the GLB bytes, converts, saves next to the .glb.
    const usdzBtn = document.createElement('button');
    usdzBtn.className = 'ghost small';
    usdzBtn.textContent = 'USDZ preview';
    usdzBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const label = usdzBtn.textContent;
      usdzBtn.disabled = true;
      usdzBtn.textContent = 'Exporting…';
      try {
        const { glbBytes } = await api.readGlbBytes(m.path);
        const usdzBytes = await glbBytesToUsdz(glbBytes);
        const { usdzPath } = await api.saveUsdz(usdzBytes, m.path);
        log(
          'USDZ preview saved: ' +
            usdzPath.split('/').pop() +
            ' — use Model Editor → Mobile AR for native verification.',
        );
        api.revealModel(usdzPath).catch(() => {}); // offer Reveal in Finder
      } catch (e) {
        log('USDZ export failed: ' + (e?.message || e));
      } finally {
        usdzBtn.disabled = false;
        usdzBtn.textContent = label;
      }
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'ghost small del';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Delete "${m.name}"? This cannot be undone.`)) return;
      try {
        await api.deleteModel(m.path);
        if (selectedModelPath === m.path) selectedModelPath = null;
        refreshLibrary();
      } catch (e) {
        log('Delete failed: ' + (e?.message || e));
      }
    });
    actions.append(revealBtn, usdzBtn, delBtn);

    el.append(name, meta, actions);
    el.addEventListener('click', () => openModel(m, el));
    list.append(el);
  }
}
$('libRefresh').addEventListener('click', refreshLibrary);
$('lib-edit-model').addEventListener('click', () => {
  if (!selectedModelPath) return;
  const name = selectedModelPath.split('/').pop().replace(/\.glb$/i, '');
  morphivController.openGenerated({ path: selectedModelPath }, name);
});

// Live updates: the main process watches the output folder and emits 'models-changed' whenever it
// changes on disk (including from OUTSIDE the app, e.g. a CLI generation). Debounce ~300ms so a burst
// of file writes coalesces into one refresh. This is ADDITIVE — the existing triggers (tab-open,
// post-generation, folder-change, manual Refresh) still run.
let _libWatchTimer = null;
api.onModelsChanged(() => {
  if (_libWatchTimer) clearTimeout(_libWatchTimer);
  _libWatchTimer = setTimeout(() => {
    _libWatchTimer = null;
    refreshLibrary();
  }, 300);
});

// ---------------------------------------------------------------- settings / keys
const KEY_META = [
  { name: 'FAL', label: 'FAL (fal.ai)', desc: 'Required — generates the 3D model.' },
  { name: 'GEMINI', label: 'GEMINI (Google)', desc: 'Optional — concept images (Imagen) + critique.' },
  { name: 'OPENAI', label: 'OPENAI', desc: 'Optional — concept images (gpt-image-1) + critique.' },
  { name: 'ANTHROPIC', label: 'ANTHROPIC (Claude)', desc: 'Optional — critique only (no image generation).' },
];

async function refreshKeyStatus() {
  let status;
  try {
    status = await api.getKeyStatus();
  } catch (e) {
    $('keyList').textContent = 'Could not read key status: ' + (e?.message || e);
    return;
  }
  $('encWarning').hidden = status.encryptionAvailable !== false;

  const byName = Object.fromEntries(status.keys.map((k) => [k.name, k]));
  $('keyList').innerHTML = '';
  for (const meta of KEY_META) {
    const s = byName[meta.name] || { set: false, masked: '' };
    const row = document.createElement('div');
    row.className = 'key-row';

    const head = document.createElement('div');
    head.className = 'head';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = meta.label;
    const desc = document.createElement('span');
    desc.className = 'desc';
    desc.textContent = ' — ' + meta.desc;
    name.appendChild(desc);
    const badge = document.createElement('span');
    badge.className = 'status ' + (s.set ? 'set' : 'unset') + (s.sessionOnly ? ' session' : '');
    badge.textContent = s.set ? (s.sessionOnly ? 'session only' : 'set ✓') : 'not set';
    head.append(name, badge);

    const masked = document.createElement('div');
    masked.className = 'masked';
    masked.textContent = s.set ? s.masked : '';

    const controls = document.createElement('div');
    controls.className = 'controls';
    const input = document.createElement('input');
    input.type = 'password';
    input.placeholder = s.set ? 'enter a new value to replace' : `paste your ${meta.name} key`;
    input.autocomplete = 'off';
    const save = document.createElement('button');
    save.className = 'save';
    save.textContent = 'Save securely';
    save.title = 'Store this key using secure OS storage. macOS may ask for permission.';
    const session = document.createElement('button');
    session.className = 'ghost';
    session.textContent = 'Use for session';
    session.title = 'Keep this key only in app memory until the app quits.';
    const clear = document.createElement('button');
    clear.className = 'clear';
    clear.textContent = 'Clear';
    clear.disabled = !s.set;

    async function saveKey(sessionOnly) {
      const val = input.value.trim();
      if (!val) return;
      save.disabled = session.disabled = true;
      try {
        if (sessionOnly) await api.setSessionKey(meta.name, val);
        else await api.setKey(meta.name, val);
        input.value = '';
        await refreshKeyStatus();
      } catch (e) {
        masked.textContent = 'Error: ' + (e?.message || e);
        save.disabled = session.disabled = false;
      }
    }
    save.addEventListener('click', () => saveKey(false));
    session.addEventListener('click', () => saveKey(true));
    clear.addEventListener('click', async () => {
      try {
        await api.clearKey(meta.name);
        await refreshKeyStatus();
      } catch (e) {
        masked.textContent = 'Error: ' + (e?.message || e);
      }
    });

    controls.append(input, save, session, clear);
    row.append(head, masked, controls);
    $('keyList').append(row);
  }
}

// ---------------------------------------------------------------- update banner
// The main process checks GitHub for a newer release on launch (fail-silent) and sends
// 'update-available' if one exists. We only show a notice + a Download link (the app is unsigned, so
// no silent self-install).
api.onUpdateAvailable(({ version, url }) => {
  $('updateText').textContent = `Version ${version} is available.`;
  const dl = $('updateDownload');
  dl.onclick = () => {
    if (url) api.openExternal(url).catch((e) => log('Could not open link: ' + (e?.message || e)));
  };
  $('updateDismiss').onclick = () => {
    $('updateBanner').hidden = true;
  };
  $('updateBanner').hidden = false;
});

// ---------------------------------------------------------------- init
refreshOutputInfo();
