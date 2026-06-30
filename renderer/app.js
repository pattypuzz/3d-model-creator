/**
 * Renderer logic for 3D Model Creator.
 *
 * The renderer makes NO API calls and never touches a key — it calls window.gen3d.* (the preload
 * bridge), which forwards to the main process. three.js + loaders come from the jsDelivr ESM CDN
 * (allowed by the CSP). The main process holds all keys and does all networking.
 */
// jsDelivr `+esm` bundles: GLTFLoader/OrbitControls import `three` via a BARE specifier, which the
// browser cannot resolve without an import map. The `+esm` variants rewrite that to a relative,
// jsDelivr-hosted `three` chunk shared by all three imports — so no import map is needed (keeping the
// CSP strict, no inline scripts) and every module references the SAME three instance.
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.160.0/+esm';
import { GLTFLoader } from 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/GLTFLoader.js/+esm';
import { OrbitControls } from 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js/+esm';
// CRITICAL: optimized GLBs use EXT_meshopt_compression (+ KHR_mesh_quantization). GLTFLoader cannot
// load them unless a MeshoptDecoder is wired in. (If we ever emit Draco, add DRACOLoader the same way.)
import { MeshoptDecoder } from 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/libs/meshopt_decoder.module.js/+esm';

const $ = (id) => document.getElementById(id);
const api = window.gen3d;

// ---------------------------------------------------------------- tabs
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('view-generate').classList.toggle('active', name === 'generate');
  $('view-settings').classList.toggle('active', name === 'settings');
  if (name === 'generate') resize();
  if (name === 'settings') refreshKeyStatus();
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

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

function frameObject(obj) {
  const box = new THREE.Box3().setFromObject(obj);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  obj.position.sub(center);
  const s = 2 / maxDim;
  obj.scale.setScalar(s);
  controls.target.set(0, 0, 0);
  camera.position.set(2.4, 1.8, 3.2);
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
    const tag = data.optimized ? 'optimized' : 'raw';
    line.textContent = `Saved ${data.fileName} (${data.sizeKb} KB, ${tag}) to:`;
    const pathEl = document.createElement('code');
    pathEl.textContent = data.path;
    $('saved').append(line, pathEl, document.createElement('br'));
    if (data.optimized && data.stats) {
      const s = document.createElement('div');
      s.style.color = 'var(--muted)';
      s.style.fontSize = '11px';
      s.textContent =
        `Optimized ${data.stats.before.triangles.toLocaleString()} → ` +
        `${data.stats.after.triangles.toLocaleString()} tris, ` +
        `${Math.round(data.stats.before.bytes / 1024)} → ${Math.round(data.stats.after.bytes / 1024)} KB.`;
      $('saved').append(s);
    }
    const reveal = document.createElement('a');
    reveal.textContent = 'Reveal in Finder';
    reveal.style.display = 'inline-block';
    reveal.style.marginTop = '6px';
    reveal.addEventListener('click', () => api.revealInFinder(data.path));
    $('saved').append(reveal);
    // Preview from the returned (optimized) bytes — parsed in-renderer, meshopt-decoded.
    showModelFromBytes(data.glbBytes);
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

// ---------------------------------------------------------------- critique
function previewDataUri() {
  renderer.render(scene, camera);
  return canvas.toDataURL('image/png');
}

$('critiqueBtn').addEventListener('click', async () => {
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
});
$('useHelm').addEventListener('click', async () => {
  if (!helmModelsDir) return;
  const res = await api.setOutputDir(helmModelsDir);
  $('outDir').textContent = res.dir;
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
  $('encWarning').hidden = status.encryptionAvailable;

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
    badge.className = 'status ' + (s.set ? 'set' : 'unset');
    badge.textContent = s.set ? 'set ✓' : 'not set';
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
    input.disabled = !status.encryptionAvailable;
    const save = document.createElement('button');
    save.className = 'save';
    save.textContent = 'Save';
    save.disabled = !status.encryptionAvailable;
    const clear = document.createElement('button');
    clear.className = 'clear';
    clear.textContent = 'Clear';
    clear.disabled = !s.set;

    save.addEventListener('click', async () => {
      const val = input.value.trim();
      if (!val) return;
      save.disabled = true;
      try {
        await api.setKey(meta.name, val);
        input.value = '';
        await refreshKeyStatus();
      } catch (e) {
        masked.textContent = 'Error: ' + (e?.message || e);
        save.disabled = false;
      }
    });
    clear.addEventListener('click', async () => {
      try {
        await api.clearKey(meta.name);
        await refreshKeyStatus();
      } catch (e) {
        masked.textContent = 'Error: ' + (e?.message || e);
      }
    });

    controls.append(input, save, clear);
    row.append(head, masked, controls);
    $('keyList').append(row);
  }
}

// ---------------------------------------------------------------- init
refreshOutputInfo();
