import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { fetchAssetPrototype } from '../../renderer/asset-prototype.mjs';
import {clone as cloneModel} from 'three/addons/utils/SkeletonUtils.js';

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
const draco = new DRACOLoader().setDecoderPath(new URL('/three/examples/jsm/libs/draco/gltf/',import.meta.url).href);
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
  const decoded = [...textures].filter(texture => texture.source.data?.width > 0 && texture.source.data?.height > 0);
  const images = new Set(decoded.map(texture => texture.source.data));
  const decodedGeometryBufferBytes = [...arrays].reduce((sum, array) => sum + array.byteLength, 0);
  const decodedTextureRGBA8EstimateBytes = [...images].reduce((sum, image) => sum + (image.width || 0)*(image.height || 0)*4, 0);
  return { decodedGeometryBufferBytes, decodedTextureRGBA8EstimateBytes, geometries: geometries.size, textures: textures.size, decodedTextures: decoded.length, decodedImages: images.size,
    decodedImageDimensions: [...images].map(image=>[image.width,image.height]).sort((a,b)=>a[0]-b[0] || a[1]-b[1]) };
}
async function verifyTextures(parsed, materialInventory) {
  const document = parsed.parser.json;
  // Only material textures referenced by scene mesh material instances are required.
  const ids = new Set();
  parsed.scene.traverse(node=>{
    for (const material of (node.material ? [node.material].flat() : [])) {
      const index = parsed.parser.associations.get(material)?.materials;
      if (Number.isInteger(index)) ids.add(index);
    }
  });
  if (!ids.size) for (const mesh of document.meshes || []) for (const primitive of mesh.primitives || []) {
    if (Number.isInteger(primitive.material)) ids.add(primitive.material);
  }
  const expected = new Set();
  function inspect(value) {
    if (!value || typeof value !== 'object') return;
    for (const [name,child] of Object.entries(value)) {
      if (/Texture$/.test(name) && Number.isInteger(child?.index)) expected.add(child.index);
      else inspect(child);
    }
  }
  for (const id of ids) inspect(document.materials?.[id]);
  for (const index of expected) {
    const texture = await parsed.parser.getDependency('texture',index);
    if (!texture?.source?.data || !(texture.source.data.width>0 && texture.source.data.height>0)) throw new Error(`Referenced GLTF texture ${index} did not decode`);
  }
  if (expected.size && (!materialInventory.decodedTextures || !materialInventory.decodedTextureRGBA8EstimateBytes)) throw new Error('Textured scene has no decoded material images');
  if (materialInventory.textures !== materialInventory.decodedTextures) throw new Error('Material contains undecoded textures');
  return { expectedReferencedTextures:expected.size, declaredTextures:document.textures?.length||0 };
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
    const payload = await fetch(url);
    if (!payload.ok) throw new Error(`HTTP ${payload.status}: ${url}`);
    array = await payload.arrayBuffer();
  }
  const fetchMs = performance.now() - fetchStart;
  const loadStart = performance.now();
  const parsed = await loader.parseAsync(array, new URL('.', url).href);
  const parseMs = performance.now() - loadStart;
  const object = parsed.scene;
  const materialInventory = inventory(object);
  const textureVerification = await verifyTextures(parsed,materialInventory);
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
      comparisons, visiblePixels, animationClips: clips, ...counts, ...materialInventory, ...textureVerification, ...(portable ? {browserReconstruction:portableStats} : {}) } };
  } finally {
    scene.remove(object);
    dispose(object);
    renderer.renderLists.dispose();
  }
}
let referenceFrame, variants;
window.prepareBenchmark = async rawUrl => {
  const errorsBefore = window.benchmarkRuntimeErrors.length;
  await MeshoptDecoder.ready;
  THREE.Cache.enabled = false;
  // Preflight establishes the reference camera without drawing or populating the HTTP cache.
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco);
  const framingUrl = new URL(rawUrl);
  framingUrl.searchParams.set('framing','1');
  const response = await fetch(framingUrl, {cache:'no-store'});
  if (!response.ok) throw new Error('Unable to load reference bounds');
  const parsed = await loader.parseAsync(await response.arrayBuffer(), new URL('.',rawUrl).href);
  try {
    await verifyTextures(parsed,inventory(parsed.scene));
    if (window.benchmarkRuntimeErrors.length !== errorsBefore) throw new Error(window.benchmarkRuntimeErrors.slice(errorsBefore).join(' | '));
    referenceFrame = bounds(parsed.scene);
  }
  finally { dispose(parsed.scene); }
  variants = {};
};
window.benchmarkOne = async (key, url, portable) => {
  const errorsBefore = window.benchmarkRuntimeErrors.length;
  try {
    variants[key] = await runVariant(url, referenceFrame, null, key === 'portable' ? portable : null);
    const errors = window.benchmarkRuntimeErrors.slice(errorsBefore);
    if (errors.length) throw new Error(errors.join(' | '));
  } catch (error) { variants[key] = {error:String(error), runtimeErrors:window.benchmarkRuntimeErrors.slice(errorsBefore)}; }
};
window.finishBenchmark = () => {
  const raw = variants.raw;
  const result = {};
  for (const [key,variant] of Object.entries(variants)) {
    if (variant.error) result[key] = {error:variant.error,runtimeErrors:variant.runtimeErrors};
    else {
      const comparisons = key !== 'raw' && raw?.pixels ? variant.pixels.map((rgba,index)=>difference(raw.pixels[index],rgba)) : [];
      result[key] = {...variant.stats, comparisons, pngs:variant.pngs};
    }
  }
  variants = {};
  return result;
};
function assemblyTransforms(selection) {
  return selection.instances.map(({id,representationId,translationM,rotationQuaternion,scale})=>({id,representationId,translationM,rotationQuaternion,scale}));
}
async function buildAssembly(selection, getModelBytes) {
  const start = performance.now();
  const models = new Map();
  const group = new THREE.Group();
  const assets = [];
  try {
    for (const instance of selection.instances) {
      if (!models.has(instance.representationId)) {
        const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco);
        const {bytes,base} = await getModelBytes(instance.representationId);
        const parsed = await loader.parseAsync(bytes,base);
        models.set(instance.representationId,parsed.scene);
        const modelStats = inventory(parsed.scene);
        assets.push({representationId:instance.representationId,...modelStats,...await verifyTextures(parsed,modelStats)});
      }
      const wrapper = new THREE.Group();
      wrapper.name = instance.id;
      wrapper.position.fromArray(instance.translationM);
      wrapper.quaternion.fromArray(instance.rotationQuaternion);
      wrapper.scale.fromArray(instance.scale);
      wrapper.add(cloneModel(models.get(instance.representationId)));
      group.add(wrapper);
    }
    return {group,assets,uniqueModels:models.size,instanceCount:group.children.length,buildMs:performance.now()-start};
  } catch(error) {
    for (const model of models.values()) dispose(model);
    throw error;
  }
}
function drawAssembly(model,frame,reference) {
  const {group,assets,uniqueModels,instanceCount,buildMs} = model;
  const materialInventory = inventory(group);
  const pixels = [], pngs = [], visiblePixels = [], comparisons = [];
  const firstDrawVsSettled = [], repeatRenderComparisons = [];
  renderer.render(scene,camera);
  gl.finish();
  const background = renderedPixels();
  scene.add(group);
  try {
    let firstRenderMs, drawCalls, triangles;
    for (const angle of views) {
      frameCamera(frame,angle);
      const start = performance.now();
      renderer.render(scene,camera);
      gl.finish();
      if (!pixels.length) {
        firstRenderMs = performance.now()-start;
        ({calls:drawCalls,triangles} = renderer.info.render);
      }
      const firstDraw = renderedPixels();
      // Separate first-frame latency from fidelity capture. Require two independent
      // synchronized draws of the settled scene to produce identical pixels.
      renderer.render(scene,camera);
      gl.finish();
      const settled = renderedPixels();
      renderer.render(scene,camera);
      gl.finish();
      const rgba = renderedPixels();
      firstDrawVsSettled.push(difference(firstDraw,settled));
      repeatRenderComparisons.push(difference(settled,rgba));
      if (!repeatRenderComparisons.at(-1).exact) throw new Error('Assembly view is not repeatably rasterized');
      const visible = difference(background,rgba).changedPixels;
      if (!visible || !triangles) throw new Error('Assembly has no visible triangles');
      if (reference) comparisons.push(difference(reference[pixels.length],rgba));
      pixels.push(rgba);
      visiblePixels.push(visible);
      pngs.push(renderer.domElement.toDataURL('image/png').split(',')[1]);
    }
    return {pixels,pngs,stats:{visiblePixels,comparisons,firstDrawVsSettled,repeatRenderComparisons,uniqueModels,instanceCount,assets,buildMs,firstRenderMs,drawCalls,triangles,...materialInventory}};
  } finally {
    scene.remove(group);
    dispose(group);
    renderer.renderLists.dispose();
  }
}
window.benchmarkAssembly = async plan => {
  const errorStart = window.benchmarkRuntimeErrors.length;
  await MeshoptDecoder.ready;
  const original = await buildAssembly(plan.selection,async id=>{
    const url = plan.originals[id];
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Original assembly asset unavailable: ${id}`);
    return {bytes:await response.arrayBuffer(),base:new URL('.',url).href};
  });
  const frame = bounds(original.group);
  const raw = drawAssembly(original,frame);
  const started = performance.now();
  const reader = await fetchAssetPrototype(plan.base);
  const selection = await reader.selectAssembly(plan.selection.id);
  if (JSON.stringify(assemblyTransforms(selection))!==JSON.stringify(assemblyTransforms(plan.selection))) throw new Error('Browser and validated source assembly transforms differ');
  const restored = await buildAssembly(selection,async id=>({bytes:(await reader.restore(id)).buffer,base:plan.base}));
  const portable = drawAssembly(restored,frame,raw.pixels);
  const errors = window.benchmarkRuntimeErrors.slice(errorStart);
  return {raw:{...raw.stats,pngs:raw.pngs},portable:{...portable.stats,pngs:portable.pngs,openBuildAndRenderMs:performance.now()-started,readerStats:reader.stats()},
    selectionStatus:selection.status,transforms:assemblyTransforms(selection),constraints:selection.constraints,
    runtimeErrors:errors};
};
window.benchmarkEnvironment = { resolution, views, frames, secureContext: window.isSecureContext, transport: 'loopback HTTP immutable static assets, standard resources use gzip-6 transport when smaller, native prototype blobs served in their stored encoding', gpuVendor: debugInfo ? gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) : null,
  gpuRenderer: debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : null, threeRevision: THREE.REVISION,
  webglVersion: gl.getParameter(gl.VERSION), userAgent: navigator.userAgent,
  warmTiming: '18 synchronized offscreen frames; renderer.render followed by gl.finish, CPU submission and GPU completion; not display FPS',
  loadTiming: 'rotating order with a shared WebGL context/decoder; untimed uncached raw parse establishes camera. Cold first family representation and warm subsequent stages use immutable HTTP cache, while portable also reuses its verified 64 MiB chunk cache; browser reader fetch/decompression/assembly included. Shader compile may affect earliest variant.' };
