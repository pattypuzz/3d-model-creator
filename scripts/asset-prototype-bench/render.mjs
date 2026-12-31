import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { fetchAssetPrototype } from '../../renderer/asset-prototype.mjs';

const resolution = 512;
const views = [0.65, 2.23, 3.81];
const frames = 18;
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(resolution, resolution);
renderer.setPixelRatio(1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);
const gl = renderer.getContext();
const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
const draco = new DRACOLoader().setDecoderPath(new URL('../../node_modules/three/examples/jsm/libs/draco/gltf/',import.meta.url).href);
const portableReaders = new Map();
const camera = new THREE.PerspectiveCamera(42, 1, 0.0001, 10000);
const pct = (array, fraction) => [...array].sort((a,b) => a-b)[Math.ceil(array.length * fraction) - 1];
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x27333a);
scene.add(new THREE.HemisphereLight(0xcfe8ff, 0xa29b87, 2.2));
const sun = new THREE.DirectionalLight(0xfff5db, 3.0);
sun.position.set(4, 6, 3);
scene.add(sun);

function frameCamera(frame, angle) {
  const radius = Math.max(frame.size * 2.0, 0.005);
  camera.position.set(frame.x + radius * Math.sin(angle), frame.y + radius * 0.32, frame.z + radius * Math.cos(angle));
  camera.near = radius / 1000;
  camera.far = radius * 12;
  camera.updateProjectionMatrix();
  camera.lookAt(frame.x, frame.y, frame.z);
}
function bounds(object) {
  const box = new THREE.Box3().setFromObject(object);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  if (!Number.isFinite(center.x + center.y + center.z + size.length()) || !size.length()) throw new Error('Empty/nonfinite bounds');
  return { x: center.x, y: center.y, z: center.z, size: Math.max(size.x, size.y, size.z) };
}
function renderedPixels() {
  if (gl.isContextLost()) throw new Error('WebGL context lost');
  const rgba = new Uint8Array(resolution * resolution * 4);
  gl.readPixels(0, 0, resolution, resolution, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
  if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL readPixels error');
  return rgba;
}
function difference(a, b) {
  let changedPixels = 0, absolute = 0, square = 0, max = 0;
  for (let i = 0; i < a.length; i += 4) {
    let changed = false;
    for (let j = 0; j < 4; j++) {
      const diff = Math.abs(a[i+j] - b[i+j]);
      changed ||= diff !== 0;
      absolute += diff;
      square += diff * diff;
      max = Math.max(max, diff);
    }
    changedPixels += Number(changed);
  }
  return { exact: changedPixels === 0, changedPixels, meanAbsoluteChannelError: absolute/a.length,
    maxChannelError: max, psnrDb: square ? 10 * Math.log10(255 ** 2 / (square/a.length)) : null };
}
function inventory(object) {
  const arrays = new Set(), textures = new Set(), geometries = new Set(), materials = new Set();
  object.traverse(node => {
    if (node.geometry) geometries.add(node.geometry);
    if (node.material) (Array.isArray(node.material) ? node.material : [node.material]).forEach(m => materials.add(m));
  });
  for (const geometry of geometries) {
    for (const attr of [geometry.index, ...Object.values(geometry.attributes), ...Object.values(geometry.morphAttributes).flat()]) {
      if (attr) arrays.add((attr.array || attr.data.array).buffer);
    }
  }
  for (const material of materials) for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
  const images = new Set([...textures].map(texture => texture.source.data).filter(Boolean));
  const decodedGeometryBufferBytes = [...arrays].reduce((sum, array) => sum + array.byteLength, 0);
  const decodedTextureRGBA8EstimateBytes = [...images].reduce((sum, image) => sum + (image.width || 0)*(image.height || 0)*4, 0);
  return { decodedGeometryBufferBytes, decodedTextureRGBA8EstimateBytes, geometries: geometries.size, textures: textures.size };
}
function dispose(object) {
  object.traverse(node => {
    node.geometry?.dispose();
    for (const material of (node.material ? [node.material].flat() : [])) {
      for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
      material.dispose();
    }
  });
}
async function runVariant(url, fixedFrame, referencePixels, portable) {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco);
  const fetchStart = performance.now();
  let array;
  let portableStats;
  if (portable) {
    const hadReader = portableReaders.has(portable.base);
    const openStart = performance.now();
    if (!hadReader) portableReaders.set(portable.base, await fetchAssetPrototype(portable.base));
    const reader = portableReaders.get(portable.base);
    const before = reader.stats();
    const openManifestMs = performance.now() - openStart;
    const restoreStart = performance.now();
    const decoded = await reader.restore(portable.representationId);
    const reconstructMs = performance.now() - restoreStart;
    const after = reader.stats();
    array = decoded.buffer;
    portableStats = { hadReader, openManifestMs, reconstructMs, cachedBytes:after.cachedBytes,
      verifiedBytes:decoded.byteLength, encodedResourceBytes:after.encodedBytes-before.encodedBytes,
      resourceRequests:after.resourceRequests-before.resourceRequests,
      reusedResources:after.reusedResources-before.reusedResources,
      manifestBytes:hadReader ? 0 : portable.manifestBytes,
      totalResourceAndManifestBytes:after.encodedBytes-before.encodedBytes+(hadReader ? 0 : portable.manifestBytes) };
  } else {
    const payload = await fetch(url, { cache: 'no-store' });
    if (!payload.ok) throw new Error(`HTTP ${payload.status}: ${url}`);
    array = await payload.arrayBuffer();
  }
  const fetchMs = performance.now() - fetchStart;
  const loadStart = performance.now();
  const parsed = await loader.parseAsync(array, new URL('.', url).href);
  const parseMs = performance.now() - loadStart;
  const object = parsed.scene;
  const clips = parsed.animations.map(clip=>({name:clip.name,duration:clip.duration,tracks:clip.tracks.map(t=>({name:t.name,keys:t.times.length}))}));
  const mixer = parsed.animations.length ? new THREE.AnimationMixer(object) : null;
  if (mixer) mixer.clipAction(parsed.animations[0]).play();
  renderer.render(scene, camera);
  gl.finish();
  const backgroundPixels = renderedPixels();
  scene.add(object);
  try {
    const frame = fixedFrame || bounds(object);
    frameCamera(frame, views[0]);
    const firstStart = performance.now();
    renderer.render(scene, camera);
    gl.finish();
    const firstRenderMs = performance.now() - firstStart;
    const counts = { drawCalls: renderer.info.render.calls, triangles: renderer.info.render.triangles };
    const pixels = [], pngs = [], comparisons = [];
    const visiblePixels = [];
    for (const [viewIndex,angle] of views.entries()) {
      if (mixer) mixer.setTime(parsed.animations[0].duration * viewIndex/3);
      frameCamera(frame, angle);
      renderer.render(scene, camera);
      gl.finish();
      const rgba = renderedPixels();
      const visible = difference(backgroundPixels,rgba).changedPixels;
      if (!visible || !counts.triangles) throw new Error('Reference/model has no visible rendered triangles');
      visiblePixels.push(visible);
      if (referencePixels) comparisons.push(difference(referencePixels[pixels.length], rgba));
      pixels.push(rgba);
      pngs.push(renderer.domElement.toDataURL('image/png').split(',')[1]);
    }
    const timings = [];
    for (let i = 0; i < frames; i++) {
      if (mixer) mixer.setTime(parsed.animations[0].duration * i/frames);
      frameCamera(frame, views[0] + i * .035);
      const t = performance.now();
      renderer.render(scene, camera);
      gl.finish();
      timings.push(performance.now() - t);
    }
    return { frame, pixels, pngs, stats: { topLevelFetchMs: fetchMs, parseAndDependencyMs: parseMs,
      firstRenderMs, loadToFirstFrameMs: fetchMs + parseMs + firstRenderMs,
      warmFrameP50Ms: pct(timings,.5), warmFrameP95Ms: pct(timings,.95),
      comparisons, visiblePixels, animationClips: clips, ...counts, ...inventory(object), ...(portable ? {browserReconstruction:portableStats} : {}) } };
  } finally {
    scene.remove(object);
    dispose(object);
    renderer.renderLists.dispose();
  }
}
window.benchmark = async (variantUrls, portable) => {
  await MeshoptDecoder.ready;
  THREE.Cache.enabled = false;
  const raw = await runVariant(variantUrls.raw);
  const results = { raw: { ...raw.stats, pngs: raw.pngs } };
  for (const [key, url] of Object.entries(variantUrls)) {
    if (key === 'raw') continue;
    try {
      const variant = await runVariant(url, raw.frame, raw.pixels);
      results[key] = { ...variant.stats, pngs: variant.pngs };
    } catch (error) {
      results[key] = { error: String(error) };
    }
  }
  try {
    const variant = await runVariant(portable.base, raw.frame, raw.pixels, portable);
    results.portable = { ...variant.stats, pngs: variant.pngs };
  } catch (error) { results.portable = {error: String(error)}; }
  return results;
};
window.benchmarkEnvironment = { resolution, views, frames, secureContext: window.isSecureContext, transport: 'loopback HTTP with Cache-Control no-store', gpuVendor: debugInfo ? gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) : null,
  gpuRenderer: debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : null, threeRevision: THREE.REVISION,
  webglVersion: gl.getParameter(gl.VERSION), userAgent: navigator.userAgent,
  warmTiming: '18 synchronized offscreen frames; renderer.render followed by gl.finish, CPU submission and GPU completion; not display FPS',
  loadTiming: 'loopback HTTP uncached loader, shared WebGL context and decoder, raw first may include shader compilation. Portable variant includes actual HTTP manifest and blob fetch, verified browser decompression and assembly with repeated family cache; Node reconstruction measured separately.' };
