import * as THREE from 'three';
import { showIdentityReview } from './asset-identity.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { parse, disposeObject } from './plant.js';
import { isSeasonProfileVersion, prepareMapleSeason } from './material-season-preview.js';
import { mapleMacroFrames, macroLightDirection } from './material-macro-preview.js';

const $ = id => document.getElementById(id);
const maps = [
  ['Albedo', 'map'], ['Roughness (green)', 'roughnessMap', 1],
  ['Normal', 'normalMap'], ['Metalness (blue)', 'metalnessMap', 2],
  ['Ambient occlusion (red)', 'aoMap', 0], ['Opacity', 'alphaMap', 1],
  ['Displacement', 'displacementMap', 0], ['Embedded albedo alpha', 'map', 3],
  ['Transmission', 'transmissionMap', 0], ['Thickness', 'thicknessMap', 1],
];
const presets = {
  studio: { sky: 1.6, ground: 0x68717a, background: 0x15191e, sun: 2, azimuth: 35, elevation: 50 },
  daylight: { sky: 1.9, ground: 0x88857b, background: 0xe8ebee, sun: 2.6, azimuth: 65, elevation: 40 },
  overcast: { sky: 2.3, ground: 0x82878b, background: 0xc9ced2, sun: 0.25, azimuth: 35, elevation: 60 },
};

function thumbnail(texture, channel) {
  const source = texture.source?.data;
  const canvas = document.createElement('canvas');
  const width = source?.width || source?.naturalWidth;
  const height = source?.height || source?.naturalHeight;
  if (!width || !height) return null;
  const ratio = Math.min(1, 140 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext('2d', { willReadFrequently: channel !== undefined });
  try {
    if (source.data) {
      // DataTexture preview for the common RGBA8 format; packed/compressed formats remain listed.
      if (source.data.length !== width * height * 4 || texture.type !== THREE.UnsignedByteType) return null;
      const temp = document.createElement('canvas');
      temp.width = width; temp.height = height;
      temp.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(source.data), width, height), 0, 0);
      context.drawImage(temp, 0, 0, canvas.width, canvas.height);
    } else context.drawImage(source, 0, 0, canvas.width, canvas.height);
    if (channel !== undefined) {
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const value = pixels.data[i + channel];
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = value;
        pixels.data[i + 3] = 255;
      }
      context.putImageData(pixels, 0, 0);
    }
    // Thumbnail retains source UV orientation and is independent of GPU lighting.
    return canvas;
  } catch { return null; }
}

function inventory(host, model, parser, version) {
  host.replaceChildren();
  if (!model) { host.textContent = 'No candidate selected.'; return; }
  const materials = new Set();
  model.traverse(node => {
    if (node.isMesh) for (const material of [].concat(node.material)) if (material) materials.add(material);
  });
  for (const [index, material] of [...materials].entries()) {
    const section = document.createElement('details');
    section.className = 'material-inventory-item';
    const title = document.createElement('summary');
    const slot = parser?.associations?.get(material)?.materials;
    title.textContent = (material.name || `Material ${index + 1}`) + (Number.isInteger(slot) ? ` · slot ${slot + 1}` : '');
    section.append(title);
    const values = document.createElement('p');
    const describe = (name, value) => typeof value === 'number' ? `${name} ${value.toFixed(2)}` : '';
    values.textContent = [describe(material.roughnessMap ? 'Roughness factor' : 'Roughness', material.roughness), describe('Metalness', material.metalness), describe('Opacity', material.opacity), material.transparent ? 'Blend' : material.alphaTest ? `Mask ${material.alphaTest.toFixed(2)}` : 'Opaque'].filter(Boolean).join(' · ');
    section.append(values);
    const optics = version?.evidence?.roleOptics?.[material.name.toLowerCase()];
    if (optics?.afterEncoded) {
      const estimate = document.createElement('p');
      estimate.textContent = `Inferred map values · roughness median ${optics.afterEncoded.roughness.p50.toFixed(2)} · normal tilt P95 ${optics.afterEncoded.normalTiltDegrees.p95.toFixed(1)}°`;
      section.append(estimate);
    }
    const tiles = document.createElement('div');
    tiles.className = 'material-map-grid';
    for (const [name, property, channel] of maps) {
      const texture = material[property];
      const tile = document.createElement('div');
      tile.className = 'material-map-tile';
      const label = document.createElement('strong');
      label.textContent = name;
      const descriptions = {map:'Visible pigment and texture color. Albedo alpha retains foliage cutout edges.',roughnessMap:'Controls diffuse versus sharp highlights.',normalMap:'Local shading direction for fine surface relief.',metalnessMap:'Metallic reflectance; botanical surfaces are generally dielectric.',aoMap:'Ambient shadowing stored in the red channel.',alphaMap:'Controls transparency independently of the albedo alpha.',displacementMap:'Geometry displacement when supported by the renderer.',transmissionMap:'Light passing through the surface when authored.',thicknessMap:'Material thickness used for transmission.'};
      tile.title = descriptions[property] || name;
      tile.append(label);
      const note = document.createElement('p');
      if (texture) {
        const preview = thumbnail(texture, channel);
        if (preview) { preview.setAttribute('aria-label', name); tile.append(preview); }
        const image = texture.source?.data;
        note.textContent = [image?.width && image?.height ? `${image.width} × ${image.height}` : 'Embedded texture', preview ? '' : 'Preview unavailable'].filter(Boolean).join(' · ');
      } else note.textContent = 'No texture map';
      tile.append(note); tiles.append(tile);
    }
    section.append(tiles); host.append(section);
    section.open = index === 0;
  }
  if (!materials.size) host.textContent = 'No mesh materials found.';
}

// Fit all eight shared bounding-box corners inside both perspective views.
function comparisonDistance(size, aspect, direction, fov) {
  const right = new THREE.Vector3(0, 1, 0).cross(direction).normalize();
  const up = direction.clone().cross(right).normalize();
  const vertical = Math.tan(THREE.MathUtils.degToRad(fov / 2)) * 0.86;
  const horizontal = vertical * Math.max(0.2, aspect);
  let distance = 0;
  for (const x of [-size.x / 2, size.x / 2]) {
    for (const y of [-size.y / 2, size.y / 2]) {
      for (const z of [-size.z / 2, size.z / 2]) {
        const corner = new THREE.Vector3(x, y, z);
        const fit = Math.max(Math.abs(corner.dot(right)) / horizontal,
          Math.abs(corner.dot(up)) / vertical);
        distance = Math.max(distance, corner.dot(direction) + fit);
      }
    }
  }
  return distance;
}

function createPane(host, model, center, size, span, comparisonAspect) {
  const scene = new THREE.Scene();
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const camera = new THREE.PerspectiveCamera(36, 1, Math.max(span / 1000, .001), Math.max(span * 30, 100));
  const controls = new OrbitControls(camera, renderer.domElement);
  // Both models are shifted by the parent's exact center so geometry changes remain visible.
  const root = new THREE.Group(); root.position.copy(center).negate(); root.add(model); scene.add(root);
  const hemi = new THREE.HemisphereLight(0xffffff, 0x68717a, 1.6);
  const sun = new THREE.DirectionalLight(0xffffff, 2);
  scene.add(hemi, sun);
  host.replaceChildren(renderer.domElement);
  const pmrem = new THREE.PMREMGenerator(renderer);
  let environment = null;
  let background = null;
  function draw() { if (host.clientWidth && host.clientHeight) renderer.render(scene, camera); }
  function resize() {
    const width = host.clientWidth, height = host.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false); camera.aspect = width / height; camera.updateProjectionMatrix(); draw();
  }
  function reset() {
    const direction = new THREE.Vector3(1.05, 0.48, 1.75).normalize();
    const distance = comparisonDistance(size, comparisonAspect(), direction, camera.fov);
    camera.position.copy(direction.multiplyScalar(Math.max(distance, camera.near * 2)));
    controls.target.set(0, 0, 0); camera.up.set(0,1,0); camera.zoom = 1; camera.updateProjectionMatrix(); controls.update(); draw();
  }
  function focus(frame) {
    controls.target.copy(frame.target);
    camera.position.copy(frame.target).addScaledVector(frame.direction, frame.distance);
    camera.up.set(0,1,0);
    camera.zoom = 1; camera.updateProjectionMatrix(); controls.update(); draw();
  }
  function lighting(preset, azimuth, elevation, intensity, direction = null) {
    const a = THREE.MathUtils.degToRad(azimuth), e = THREE.MathUtils.degToRad(elevation);
    sun.position.copy(direction || new THREE.Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e))).multiplyScalar(span * 4);
    sun.intensity = intensity; hemi.intensity = preset.sky; hemi.groundColor.setHex(preset.ground);
    if (!background) scene.background = new THREE.Color(preset.background);
    draw();
  }
  function setEnvironment(texture) {
    const next = texture ? pmrem.fromEquirectangular(texture) : null;
    scene.environment = next?.texture || null;
    environment?.dispose(); environment = next; draw();
  }
  function setBackdrop(image, preset) {
    const next = image ? new THREE.Texture(image) : null;
    if (next) { next.colorSpace = THREE.SRGBColorSpace; next.needsUpdate = true; }
    scene.background = next || new THREE.Color(preset.background);
    background?.dispose(); background = next; draw();
  }
  const observer = new ResizeObserver(resize); observer.observe(host);
  controls.addEventListener('change', draw); reset(); resize();
  return { camera, controls, draw, reset, focus, lighting, setEnvironment, setBackdrop, dispose() {
    observer.disconnect(); controls.dispose(); scene.environment = null; scene.background = null;
    environment?.dispose(); background?.dispose(); pmrem.dispose(); disposeObject(model);
    renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove();
  }};
}

export function createMaterialStudioController(api, navigate) {
  let active = false, request = 0, backdropRequest = 0, hdriRequest = 0;
  let assets = [], panes = [], seasonal = [], backdrop = null, hdri = null, mapInventory = [], busy = false, comparisonReady = false, splitAvailable = false;
  let macroFrames = null;
  const macroView = document.createElement('select');
  macroView.id = 'material-macro-view';
  macroView.setAttribute('aria-label', 'Surface view');
  macroView.append(new Option('Whole model', 'whole'), new Option('Bark close-up', 'bark'), new Option('Leaf close-up', 'leaf'));
  macroView.disabled = true; macroView.hidden = true;
  $('material-reset-view').before(macroView);
  const macroNote = document.createElement('p');
  macroNote.id = 'material-macro-note'; macroNote.className = 'muted'; macroNote.hidden = true;
  $('material-status').after(macroNote);
  const relight = document.createElement('select');
  relight.id = 'material-macro-relight';
  const relightLabel = document.createElement('label');
  relightLabel.htmlFor = relight.id; relightLabel.textContent = 'Close-up lighting';
  relight.append(new Option('Use lighting above', 'custom'), new Option('Front light', 'front'), new Option('Raking light', 'raking'), new Option('Backlight', 'back'));
  relight.disabled = true; relight.hidden = true; relightLabel.hidden = true;
  $('material-intensity').after(relightLabel, relight);
  $('material-split').title = 'Create two independently editable roles with inferred normal and roughness maps; preserve the original albedo, UVs and geometry';
  const status = text => { $('material-status').textContent = text; };
  const asset = () => assets.find(item => item.assetId === $('material-asset').value);
  const selectedVersion = () => glbs(asset()).find(version => version.versionId === $('material-candidate').value);
  const mapStatus = text => { $('material-map-status').textContent = text; };
  const reviewStatus = text => { $('material-review-status').textContent = text; };
  const label = version => version.recipe === 'original' ? 'Original' : `${version.recipe} · ${new Date(version.createdAt).toLocaleString()}`;
  const preset = () => presets[$('material-preset').value] || presets.studio;
  const glbs = item => item?.versions?.filter(version => version.fileName.toLowerCase().endsWith('.glb')) || [];
  function clearPanes() {
    comparisonReady = false;
    splitAvailable = false;
    macroFrames = null; macroView.disabled = true; macroView.hidden = true; macroView.value = 'whole';
    relight.disabled = true; relight.hidden = true; relightLabel.hidden = true; relight.value = 'custom'; macroNote.hidden = true;
    $('material-split').hidden = true;
    for (const entry of seasonal) entry?.dispose(); seasonal = [];
    for (const pane of panes) pane.dispose(); panes = [];
    for (const id of ['material-before', 'material-after', 'material-before-inventory', 'material-after-inventory']) $(id).replaceChildren();
  }
  function lights() {
    const frame = macroFrames?.[macroView.value];
    const direction = frame && relight.value !== 'custom' ? macroLightDirection(frame, relight.value) : null;
    // A single controlled directional source with low common fill reveals
    // highlights under raking light and transmission under backlight.
    const lightingPreset = direction ? { ...preset(), sky: .45 } : preset();
    for (const pane of panes) pane.lighting(lightingPreset, Number($('material-sun-angle').value), Number($('material-sun-elevation').value), Number($('material-intensity').value), direction);
  }
  function setPreset() {
    relight.value = 'custom';
    $('material-sun-angle').value = preset().azimuth;
    $('material-sun-elevation').value = preset().elevation;
    $('material-intensity').value = preset().sun;
    lights();
  }
  function chooseMacro() {
    const frame = macroFrames?.[macroView.value];
    relight.disabled = !frame;
    relight.hidden = !frame; relightLabel.hidden = !frame;
    if (!frame) {
      relight.value = 'custom'; macroNote.hidden = true;
      panes[0]?.reset(); lights(); return;
    }
    macroNote.hidden = false;
    macroNote.textContent = `${frame.role === 'bark' ? 'Bark' : 'Leaf'} · ${(frame.extent * 100).toFixed(1)} cm vertical view at an opaque source surface · matched cameras`;
    macroNote.dataset.role = frame.role;
    macroNote.dataset.extent = String(frame.extent);
    macroNote.dataset.targetAlpha = String(frame.targetAlpha);
    macroNote.dataset.triangle = String(frame.sourceTriangle);
    macroNote.dataset.targetUV = JSON.stringify(frame.targetUV);
    macroNote.dataset.target = JSON.stringify(frame.target.toArray());
    macroNote.dataset.direction = JSON.stringify(frame.direction.toArray());
    macroNote.dataset.distance = String(frame.distance);
    if (relight.value === 'custom') relight.value = 'front';
    panes[0]?.focus(frame); lights();
  }
  function sync() {
    let changing = false;
    for (const pane of panes) pane.controls.addEventListener('change', () => {
      if (changing) return;
      changing = true;
      try {
        for (const peer of panes) if (peer !== pane) {
          peer.camera.position.copy(pane.camera.position); peer.camera.up.copy(pane.camera.up);
          peer.camera.zoom = pane.camera.zoom; peer.camera.updateProjectionMatrix();
          peer.controls.target.copy(pane.controls.target); peer.controls.update(); peer.draw();
        }
      } finally { changing = false; }
    });
  }
  async function loadComparison() {
    const token = ++request;
    clearPanes();
    const current = asset();
    showIdentityReview($('material-identity-review'),current);
    const versions = glbs(current);
    const candidate = versions.find(version => version.versionId === $('material-candidate').value);
    const before = versions.find(version => version.versionId === (candidate?.parentVersionId || current?.originalVersionId));
    if (!before || !candidate) { status('Choose a local GLB asset and version.'); return; }
    status('Loading local versions…');
    $('material-season').disabled = true;
    $('material-leaf-light').checked = false;
    $('material-leaf-light').disabled = true;
    mapInventory = []; clearAdjustmentFields(); syncControls();
    const pair = [before, candidate];
    const results = await Promise.allSettled(pair.map(async version => {
      const data = await api.plantReadVersion(current.assetId, version.versionId);
      const result = await parse(data.bytes);
      return result;
    }));
    const parsed = results.map(result => result.status === 'fulfilled' ? result.value : null);
    const models = parsed.map(result => result?.scene || null);
    if (token !== request || !active) { models.forEach(disposeObject); return; }
    const failure = results.find(result => result.status === 'rejected');
    if (failure) { models.forEach(disposeObject); status(`Unable to load GLB: ${failure.reason?.message || failure.reason}`); return; }
    try {
      const parentBounds = new THREE.Box3().setFromObject(models[0]);
      const candidateBounds = new THREE.Box3().setFromObject(models[1]);
      if (parentBounds.isEmpty() || candidateBounds.isEmpty()) throw new Error('Both comparison versions require visible geometry.');
      const bounds = parentBounds.clone().union(candidateBounds);
      const center = bounds.getCenter(new THREE.Vector3());
      const size = bounds.getSize(new THREE.Vector3());
      const span = Math.max(...size.toArray());
      if (bounds.isEmpty() || !Number.isFinite(span) || span <= 0) throw new Error('Source GLB has no visible bounds.');
      const hosts = [$('material-before'), $('material-after')];
      const comparisonAspect = () => Math.min(...hosts.map(host =>
        host.clientWidth && host.clientHeight ? host.clientWidth / host.clientHeight : 1));
      if (pair.every(isSeasonProfileVersion)) {
        macroFrames = mapleMacroFrames(models[0], bounds, span);
        macroView.disabled = !macroFrames;
        macroView.hidden = !macroFrames;
      }
      panes.push(createPane(hosts[0], models[0], center, size, span, comparisonAspect));
      panes.push(createPane(hosts[1], models[1], center, size, span, comparisonAspect));
      inventory($('material-before-inventory'), models[0], parsed[0].parser, pair[0]); inventory($('material-after-inventory'), models[1], parsed[1].parser, pair[1]);
      seasonal = models.map((model, index) => prepareMapleSeason(model, pair[index]));
      const supported = seasonal.every(Boolean);
      $('material-season').disabled = !supported;
      $('material-leaf-light').disabled = !supported;
      $('material-season').value = 'source';
      $('material-season-note').textContent = supported ? 'Spring and autumn are illustrative foliage-only colors. Leaf backlighting approximates green-biased diffuse transmission on this desktop preview. Native AR appearance requires review. Use Animation Studio for winter leaf shedding.' : 'Seasonal preview requires the calibrated maple source or a preserved derivative. Use Animation Studio for supported seasonal animations.';
      const inspected = await api.plantPbrInventory(current.assetId, candidate.versionId);
      if (!active || token !== request) return;
      mapInventory = inspected.materials || [];
      splitAvailable = inspected.canSplitBarkLeaf === true;
      const visibleSlots = new Map();
      models[1].traverse(node => {
        if (!node.isMesh || !node.visible) return;
        for (const material of [].concat(node.material)) {
          const slot = parsed[1].parser?.associations?.get(material)?.materials;
          if (Number.isInteger(slot)) visibleSlots.set(slot, material);
        }
      });
      for (const row of mapInventory) {
        const material = visibleSlots.get(row.materialIndex);
        if (!material) continue;
        for (const [slot, property] of [['baseColor','map'],['normal','normalMap'],['metallicRoughness','roughnessMap'],['occlusion','aoMap']]) {
          if (row[slot]?.present && !material[property]) throw new Error('A declared texture failed to load in the model preview.');
        }
      }
      if (mapInventory.length && !visibleSlots.size) throw new Error('Preview could not identify the visible material slots.');

      $('material-index').replaceChildren(...mapInventory.map(item => new Option(item.name, item.materialIndex)));
      comparisonReady = true; syncControls();
      for (const pane of panes) { pane.setBackdrop(backdrop, preset()); if (hdri) pane.setEnvironment(hdri); }
      sync(); panes[0].reset(); lights();
      const opticalNote = candidate.evidence?.roleOptics ? ' Bark and leaf have separate inferred normal and roughness maps.' : '';
      status(before.versionId === candidate.versionId ? 'Original shown on both sides. Select a candidate to compare changes.' : `${label(before)} → ${label(candidate)}. Both views share camera and lighting.${opticalNote}`);
    } catch (error) {
      if (!active || token !== request) return;
      models.slice(panes.length).forEach(disposeObject); clearPanes(); syncControls(); status(error.message);
    }
  }
  function chooseVersions(preferred) {
    const current = asset(); const versions = glbs(current);
    // The calibrated maple requires the generated animation's isolated foliage geometry.
    // Ordinary GLBs may share a bark/leaf atlas, so static material tinting is unsafe.
    $('material-season').value = 'source';
    $('material-season').disabled = true;
    $('material-season-note').textContent = current?.growthComponentProfile === 'japanese-laceleaf-maple' || /maple/i.test(current?.plantName || current?.name || '')
      ? 'Use Animation Studio to preview a seasonal canopy when an isolated foliage animation is available.'
      : 'Seasonal appearance requires a validated foliage-specific asset.';
    const field = $('material-candidate');
    field.replaceChildren(...versions.map(version => new Option(label(version), version.versionId)));
    field.disabled = !versions.length;
    field.value = versions.find(version => version.versionId === current?.acceptedVersionId)?.versionId || versions.at(-1)?.versionId || '';
    if (field.value === current?.originalVersionId && versions.length > 1) field.value = versions.at(-1).versionId;
    if (typeof preferred === 'string' && versions.some(version => version.versionId === preferred)) field.value = preferred;
    loadComparison();
  }
  async function show() {
    active = true; const token = ++request;
    try {
      const list = await api.plantList();
      if (!active || token !== request) return;
      assets = list.filter(item => !item.unavailable && item.kind === 'model3d' && glbs(item).length);
      const field = $('material-asset'), saved = field.value;
      field.replaceChildren(...assets.map(item => new Option([item.plantName || item.name, item.catalogAssetId].filter(Boolean).join(' · '), item.assetId)));
      if (assets.some(item => item.assetId === saved)) field.value = saved;
      setPreset(); chooseVersions();
    } catch (error) { if (active && token === request) status(error.message); }
  }
  function clearAdjustmentFields() {
    for (const id of ['material-roughness','material-metalness','material-normal-strength','material-alpha-cutoff','material-alpha-mode']) $(id).value = '';
  }
  function syncControls() {
    const item = mapInventory.find(row => row.materialIndex === Number($('material-index').value));
    const usable = comparisonReady && !!item && !!selectedVersion() && !busy;
    $('material-generate-normal').disabled = !usable || item.normal.present;
    $('material-generate-roughness').disabled = !usable || item.metallicRoughness.present;
    $('material-generate-albedo').disabled = !usable || !item.baseColor.supported || item.unlit;
    $('material-generate').disabled = !usable || !item.baseColor.supported || item.unlit ||
        !['material-generate-normal','material-generate-roughness','material-generate-albedo'].some(id => !$(id).disabled && $(id).checked);
    $('material-split').hidden = !splitAvailable;
    $('material-split').disabled = !usable || !splitAvailable;
    $('material-adjust').disabled = !usable;
    $('material-attach').disabled = !usable || !item.baseColor.supported;
    $('material-index').disabled = busy || !mapInventory.length;
    $('material-asset').disabled = busy;
    $('material-candidate').disabled = busy || !selectedVersion();
    const version = selectedVersion(), current = asset();
    const isCandidate = comparisonReady && version && current && version.versionId !== current.originalVersionId && version.versionId !== current.acceptedVersionId && !current.decisions?.some(decision=>decision.versionId===version.versionId);
    $('material-approve').disabled = busy || !isCandidate;
    $('material-keep').disabled = busy || !isCandidate;
    const accepted = current?.versions?.find(item => item.versionId === current.acceptedVersionId);
    $('material-export').disabled = busy || !accepted || !current.decisions?.some(decision=>decision.acceptedVersionId===accepted.versionId);
    $('material-accepted').textContent = accepted ? 'Accepted: '+label(accepted) : 'No accepted model.';
  }
  async function candidateOperation(operation) {
    const current = asset(), parent = selectedVersion();
    if (!current || !parent || busy) return;
    busy = true; syncControls(); mapStatus('Creating a local review candidate…');
    try {
      const manifest = await operation(current, parent);
      if (!manifest) { mapStatus('No map selected.'); return; }
      assets = assets.map(item => item.assetId === manifest.assetId ? {...item,...manifest} : item);
      const created = manifest.versions.findLast(version => !current.versions.some(previous => previous.versionId === version.versionId));
      if (!created) throw new Error('No candidate was created.');
      if (active) chooseVersions(created.versionId);
      mapStatus('Candidate created. Inspect the matched previews before approving.');
    } catch (error) { mapStatus(error.message); }
    finally { busy = false; if (active) syncControls(); }
  }
  async function decide(action) {
    const current=asset(), version=selectedVersion();
    if (!current || !version || busy) return;
    busy=true;syncControls();
    try {
      const manifest=await api.plantDecision(current.assetId,version.versionId,action);
      assets=assets.map(item=>item.assetId===manifest.assetId?{...item,...manifest}:item);
      reviewStatus(action==='accept'?'Candidate approved. Export the accepted version when ready.':'Candidate rejected; accepted source retained.');
      chooseVersions(version.versionId);
    } catch(error){reviewStatus(error.message);}
    finally{busy=false;syncControls();}
  }
  function clearBackdrop() {
    ++backdropRequest; backdrop = null; $('material-backdrop').value = '';
    for (const pane of panes) pane.setBackdrop(null, preset());
  }
  function clearHdri() {
    ++hdriRequest; hdri?.dispose(); hdri = null; $('material-hdri').value = '';
    for (const pane of panes) pane.setEnvironment(null);
  }
  function hide() { active = false; ++request; clearPanes(); clearBackdrop(); clearHdri(); }
  $('material-asset').onchange = () => chooseVersions();
  $('material-candidate').onchange = loadComparison;
  $('material-index').onchange = () => { clearAdjustmentFields(); syncControls(); };
  $('material-open-catalog').onclick = () => navigate('catalog');
  $('material-open-review').onclick = () => navigate('review');
  $('material-open-animation').onclick = () => navigate('animation');
  $('material-season').onchange = () => {
    const season = $('material-season').value;
    if (season === 'winter') { $('material-season').value = 'source'; navigate('animation'); return; }
    for (const controller of seasonal) controller?.apply(season);
    for (const pane of panes) pane.draw();
  };
  for (const id of ['material-generate-normal','material-generate-roughness','material-generate-albedo']) $(id).onchange = syncControls;
  $('material-leaf-light').onchange = () => {
    seasonal[1]?.setBacklight($('material-leaf-light').checked);
    panes[1]?.draw();
  };
  $('material-generate').onclick = () => {
    const maps = [];
    if (!$('material-generate-normal').disabled && $('material-generate-normal').checked) maps.push('normal');
    if (!$('material-generate-roughness').disabled && $('material-generate-roughness').checked) maps.push('roughness');
    if (!$('material-generate-albedo').disabled && $('material-generate-albedo').checked) maps.push('albedo');
    const recipe = {materialIndex:Number($('material-index').value),profile:$('material-profile').value,maps};
    candidateOperation((current,parent) => api.plantPbrCandidate(current.assetId,parent.versionId,recipe));
  };
  $('material-split').onclick = () => candidateOperation(async (current,parent) => {
    try { return await api.plantPbrCandidate(current.assetId,parent.versionId,{operation:'split-bark-leaf',refineOptics:true}); }
    catch (error) {
      if (!/requires the local Python worker|No module named ['"](?:PIL|numpy)['"]/i.test(error.message)) throw error;
      if (!confirm('Local surface-map refinement is unavailable. Separate the bark and leaves while preserving the source maps?')) return null;
      return api.plantPbrCandidate(current.assetId,parent.versionId,{operation:'split-bark-leaf'});
    }
  });
  $('material-adjust').onclick = () => candidateOperation((current,parent) => {
    const recipe={materialIndex:Number($('material-index').value)};
    for (const [field,id] of [['roughness','material-roughness'],['metallic','material-metalness'],['normalScale','material-normal-strength'],['alphaCutoff','material-alpha-cutoff']]) {
      if ($(id).value !== '') recipe[field]=Number($(id).value);
    }
    if ($('material-alpha-mode').value) recipe.alphaMode=$('material-alpha-mode').value;
    return api.plantMaterialCandidate(current.assetId,parent.versionId,recipe);
  });
  $('material-attach').onclick = () => candidateOperation((current,parent)=>api.plantPbrAttach(current.assetId,parent.versionId,{materialIndex:Number($('material-index').value),slot:$('material-attach-slot').value}));
  $('material-approve').onclick = () => decide('accept');
  $('material-keep').onclick = () => decide('reject');
  $('material-export').onclick = async () => {
    if (!asset() || busy) return;
    busy=true;syncControls();reviewStatus('Exporting accepted version…');
    try {
      const result=await api.plantExport(asset().assetId);
      const materialAudit=result.receipt?.files?.ar?.materialAudit;
      const nativeResult=materialAudit?.status==='verified-texture-bindings'
        ? 'Native USDZ verified for structure, placement and texture bindings. Device appearance requires review.'
        : materialAudit?.status==='failed'
          ? 'Native USDZ verified for structure and placement. Material audit failed: '+materialAudit.reason
          : 'Native USDZ verified for structure and placement. Material binding and device appearance require review.';
      reviewStatus(result.canceled?'Export canceled.':result.arStatus==='failed'?'GLB exported; native USDZ held: '+result.arError:'Accepted asset exported. '+(result.arStatus==='verified'?nativeResult:'See the export receipt.'));
    }
    catch(error){reviewStatus(error.message);}
    finally{busy=false;syncControls();}
  };

  $('material-preset').onchange = setPreset;
  macroView.onchange = chooseMacro;
  relight.onchange = lights;
  for (const id of ['material-sun-angle', 'material-sun-elevation']) $(id).oninput = () => { relight.value = 'custom'; lights(); };
  $('material-intensity').oninput = lights;
  $('material-reset-view').onclick = () => { macroView.value = 'whole'; chooseMacro(); };
  $('material-clear-backdrop').onclick = clearBackdrop;
  $('material-clear-hdri').onclick = clearHdri;
  $('material-backdrop').onchange = async event => {
    const file = event.target.files[0]; if (!file) return;
    if (file.size > 20 * 1024 * 1024) { status('Backdrop must be under 20 MB.'); return; }
    const token = ++backdropRequest; const url = URL.createObjectURL(file);
    try {
      const image = new Image(); image.src = url; await image.decode();
      if (image.naturalWidth * image.naturalHeight > 24_000_000) throw new Error('Backdrop exceeds 24 megapixels.');
      if (!active || token !== backdropRequest) return;
      backdrop = image; for (const pane of panes) pane.setBackdrop(backdrop, preset());
    } catch (error) { if (active && token === backdropRequest) status(`Backdrop unavailable: ${error.message}`); }
    finally { URL.revokeObjectURL(url); }
  };
  $('material-hdri').onchange = async event => {
    const file = event.target.files[0]; if (!file) return;
    if (file.size > 64 * 1024 * 1024) { status('HDRI must be under 64 MB.'); return; }
    const token = ++hdriRequest;
    try {
      const buffer = await file.arrayBuffer();
      if (!active || token !== hdriRequest) return;
      const header = new TextDecoder().decode(buffer.slice(0,8192));
      const dimensions = /-Y\s+(\d+)\s+\+X\s+(\d+)/.exec(header);
      if (!dimensions || Number(dimensions[1]) * Number(dimensions[2]) > 16_000_000) throw new Error('HDRI must use a supported orientation and be under 16 megapixels.');
      const data = new RGBELoader().parse(buffer);
      const texture = new THREE.DataTexture(data.data, data.width, data.height, THREE.RGBAFormat, data.type);
      texture.colorSpace = THREE.LinearSRGBColorSpace; texture.mapping = THREE.EquirectangularReflectionMapping;
      texture.minFilter = texture.magFilter = THREE.LinearFilter; texture.generateMipmaps = false; texture.flipY = true; texture.needsUpdate = true;
      try { for (const pane of panes) pane.setEnvironment(texture); }
      catch (error) { texture.dispose(); throw error; }
      hdri?.dispose(); hdri = texture;
    } catch (error) { if (active && token === hdriRequest) status(`HDRI unavailable: ${error.message}`); }
  };
  return { show, hide };
}
