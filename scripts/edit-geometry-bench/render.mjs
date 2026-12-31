import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { batchControls } from './batch.mjs';

// Fixed camera orientations, established independently of the models under test.
// Source bounds establish scale and framing. The closeup target is selected only
// from the partitioned reference's controls, never from a candidate.
const VISIBILITY_VIEWS = [
  {id:'fit-front', azimuth:0.41, elevation:0.20},
  {id:'fit-side', azimuth:2.26, elevation:0.32},
  {id:'fit-back', azimuth:4.27, elevation:0.16},
];
const HELDOUT_VISIBILITY_VIEWS = [
  {id:'heldout-fit-north', azimuth:1.52, elevation:0.37},
  {id:'heldout-fit-west', azimuth:3.11, elevation:0.10},
  {id:'heldout-fit-south', azimuth:5.71, elevation:0.45},
];
const CONFIRMATION_VISIBILITY_VIEWS = [
  {id:'confirmation-fit-low',azimuth:0.18,elevation:0.08},
  {id:'confirmation-fit-high',azimuth:2.89,elevation:0.58},
  {id:'confirmation-fit-diagonal',azimuth:4.89,elevation:0.24},
];
const TRAINING_COLOR_VIEWS = [
  {id:'training-wide', azimuth:0.81, elevation:0.29, light:0},
  {id:'training-rear', azimuth:3.83, elevation:0.37, light:1},
  {id:'training-close', azimuth:2.78, elevation:0.19, light:0, close:true},
];
const HELDOUT_COLOR_VIEWS = [
  {id:'held-out-wide', azimuth:1.23, elevation:0.13, light:0},
  {id:'held-out-high', azimuth:5.09, elevation:0.52, light:1},
  {id:'held-out-close', azimuth:3.34, elevation:0.28, light:1, close:true},
];
const CONFIRMATION_COLOR_VIEWS = [
  {id:'confirmation-wide',azimuth:1.85,elevation:0.21,light:2},
  {id:'confirmation-high',azimuth:4.51,elevation:0.62,light:3},
  {id:'confirmation-close',azimuth:0.97,elevation:0.46,light:2,close:true},
];
// Fresh higher-resolution confirmation angles, chosen before the follow-up renders.
const CHALLENGE_VISIBILITY_VIEWS = [
  {id:'challenge-fit-east',azimuth:0.54,elevation:0.49},
  {id:'challenge-fit-west',azimuth:3.55,elevation:0.06},
  {id:'challenge-fit-north',azimuth:5.22,elevation:0.31},
];
const CHALLENGE_COLOR_VIEWS = [
  {id:'challenge-wide',azimuth:2.01,elevation:0.18,light:4},
  {id:'challenge-cool-front',azimuth:5.39,elevation:0.41,light:5},
  {id:'challenge-close',azimuth:3.69,elevation:0.31,light:4,close:true},
];
// Independent final-delivery positions, fixed before timing or candidate renders.
const DELIVERY_VISIBILITY_VIEWS = [
  {id:'delivery-fit-low',azimuth:0.99,elevation:0.05},
  {id:'delivery-fit-west',azimuth:3.97,elevation:0.43},
  {id:'delivery-fit-east',azimuth:5.92,elevation:0.23},
];
const DELIVERY_COLOR_VIEWS = [
  {id:'delivery-wide',azimuth:2.52,elevation:0.27,light:2},
  {id:'delivery-high',azimuth:4.98,elevation:0.56,light:5},
  {id:'delivery-close',azimuth:0.29,elevation:0.35,light:3,close:true},
];
const MACRO_COLOR_VIEWS = [
  {id:'macro-wide',azimuth:0.37,elevation:0.22,light:2},
  {id:'macro-front',azimuth:1.16,elevation:0.12,light:4,macro:true},
  {id:'macro-back',azimuth:4.31,elevation:0.21,light:5,macro:true},
];
const renderer = new THREE.WebGLRenderer({antialias:false, preserveDrawingBuffer:true});
renderer.setPixelRatio(1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
document.body.appendChild(renderer.domElement);
const gl = renderer.getContext();
const info = gl.getExtension('WEBGL_debug_renderer_info');
const gpuTimer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
const draco = new DRACOLoader().setDecoderPath('/three/examples/jsm/libs/draco/gltf/');
let ktx2;
const camera = new THREE.PerspectiveCamera(42, 1, 0.001, 1000);
const scene = new THREE.Scene();
const fill = new THREE.HemisphereLight();
const key = new THREE.DirectionalLight();
scene.add(fill, key);
const background = new THREE.Color(0x27333a);
const black = new THREE.Color(0);
let resolution, target;

function light(view) {
  const lightPresets=[
    {sky:0xe4ecff, ground:0xa5a191, fill:2.0, sun:0xfffaf0, key:2.7, position:[3,5,4]},
    {sky:0xd7eaff, ground:0x9a8876, fill:1.6, sun:0xffe6cc, key:2.5, position:[-4,3,-2]},
    {sky:0xf0f4ff, ground:0x8c9680, fill:1.3, sun:0xf4edda, key:3.1, position:[-3,2,5]},
    {sky:0xd6deee, ground:0xc2ad93, fill:2.4, sun:0xffffff, key:1.9, position:[5,4,-3]},
    {sky:0xf8efe0, ground:0x8d8581, fill:1.5, sun:0xffe6be, key:2.8, position:[2,6,-4]},
    {sky:0xd1e5ff, ground:0x84908c, fill:0.9, sun:0xf7f6e7, key:3.6, position:[-5,3,2]},
  ];
  const preset=lightPresets[view.light ?? 0];
  fill.color.setHex(preset.sky); fill.groundColor.setHex(preset.ground); fill.intensity = preset.fill;
  key.color.setHex(preset.sun); key.intensity = preset.key; key.position.set(...preset.position);
}
function frame(object) {
  object.updateWorldMatrix(true,true);
  const box = new THREE.Box3().setFromObject(object);
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  if (!(Number.isFinite(sphere.radius) && sphere.radius > 0 && sphere.center.toArray().every(Number.isFinite))) throw new Error('Empty or nonfinite geometry bounds');
  return {center:sphere.center, radius:sphere.radius};
}
function macroFrame(model,sourceFrame) {
  model.object.updateWorldMatrix(true,true);
  const point=new THREE.Vector3(), center=new THREE.Vector3();
  let best=Infinity;
  for (const {mesh} of model.entries) {
    const positions=mesh.geometry.getAttribute('position');
    for (let i=0;i<positions.count;i++) {
      point.fromBufferAttribute(positions,i).applyMatrix4(mesh.matrixWorld);
      const distance=point.distanceToSquared(sourceFrame.center);
      if (distance<best) {best=distance;center.copy(point);}
    }
  }
  if (!Number.isFinite(best)) throw new Error('No source surface for macro camera');
  return {center,radius:sourceFrame.radius*0.10};
}
function aim(view, sourceFrame, closeFrame) {
  const focus = view.macro ? closeFrame.macro : view.close ? closeFrame : sourceFrame;
  const distance = focus.radius / Math.sin(THREE.MathUtils.degToRad(camera.fov/2)) * 1.18;
  const direction = new THREE.Vector3(Math.cos(view.elevation)*Math.sin(view.azimuth), Math.sin(view.elevation), Math.cos(view.elevation)*Math.cos(view.azimuth));
  camera.position.copy(focus.center).addScaledVector(direction,distance);
  camera.near = Math.max(sourceFrame.radius * 0.0001, 0.000001);
  camera.far = Math.max(sourceFrame.radius * 12, distance + sourceFrame.radius * 4);
  camera.updateProjectionMatrix();
  camera.lookAt(focus.center);
  camera.updateMatrixWorld();
  light(view);
}
function checkGL(operation) {
  if (gl.isContextLost()) throw new Error('WebGL context lost');
  const error = gl.getError();
  if (error !== gl.NO_ERROR) throw new Error(`${operation} WebGL error ${error}`);
}
function assertPageErrors(start) {
  const errors = window.benchmarkErrors.slice(start);
  if (errors.length) throw new Error(errors.join(' | '));
}
const CARD_ATTRIBUTE='_morphiv_card_clip'; // GLTFLoader lowercases unknown glTF semantics.
const CARD_SEMANTIC='_MORPHIV_CARD_CLIP';
function insertShaderChunk(source,marker,addition,before=false) {
  if (!source.includes(marker)) throw new Error(`Analytic card shader missing ${marker}`);
  return source.replace(marker,before ? `${addition}\n${marker}` : `${marker}\n${addition}`);
}
function injectCardClip(shader) {
  shader.vertexShader=insertShaderChunk(shader.vertexShader,'#include <common>',
    `attribute vec2 ${CARD_ATTRIBUTE};\nvarying vec2 morphivCardClip;`);
  shader.vertexShader=insertShaderChunk(shader.vertexShader,'#include <begin_vertex>',`morphivCardClip = ${CARD_ATTRIBUTE};`);
  shader.fragmentShader=insertShaderChunk(shader.fragmentShader,'#include <common>','varying vec2 morphivCardClip;');
  // The vertex varying is perspective-correct. Sample existing material maps
  // first, preserving implicit texture derivatives, and clip immediately before
  // the source alpha-test. This changes coverage without replacing PBR shading.
  shader.fragmentShader=insertShaderChunk(shader.fragmentShader,'#include <alphatest_fragment>',
    'if (any(lessThan(morphivCardClip, vec2(0.0))) || any(greaterThan(morphivCardClip, vec2(1.0)))) discard;',true);
}
function cardGeometryInfo(geometry,enabled) {
  const attribute=geometry.getAttribute(CARD_ATTRIBUTE);
  if (!attribute) return null;
  if (!enabled) throw new Error(`Custom ${CARD_SEMANTIC} requires the explicit analyticCards research renderer`);
  const position=geometry.getAttribute('position');
  const array=attribute.array || attribute.data?.array;
  if (!position || attribute.itemSize!==2 || attribute.count!==position.count || attribute.normalized || !(array instanceof Float32Array)) throw new Error('Malformed analytic card clip attribute');
  const indices=geometry.index;
  const elementCount=indices?.count || position.count;
  if (elementCount%3 || geometry.drawRange.start!==0 || geometry.drawRange.count<elementCount) throw new Error('Analytic cards require complete triangle draw ranges');
  let cards=0,ordinaryTriangles=0;
  for (let i=0;i<elementCount;i+=3) {
    let sentinel=0,code=0;
    for (let j=i;j<i+3;j++) {
      const index=indices ? indices.getX(j) : j;
      if (!Number.isInteger(index) || index<0 || index>=attribute.count) throw new Error('Invalid analytic card index');
      const x=attribute.getX(index),y=attribute.getY(index);
      if (x===0.5 && y===0.5) sentinel++;
      else if (x===0 && y===0) code|=1;
      else if (x===2 && y===0) code|=2;
      else if (x===0 && y===2) code|=4;
      else throw new Error(`Unexpected analytic card coordinate (${x},${y})`);
    }
    if (sentinel===3) ordinaryTriangles++;
    else if (sentinel===0 && code===7) cards++;
    else throw new Error('Mixed or incomplete analytic card triangle');
  }
  return {cards,ordinaryTriangles};
}
function analyticColorMaterial(material,stats) {
  if ((!material.isMeshStandardMaterial && !material.isMeshBasicMaterial) || material.wireframe || material.transparent || material.alphaHash || material.transmission>0) {
    throw new Error(`Unsupported analytic card material ${material.type}`);
  }
  if (material.onBeforeCompile!==THREE.Material.prototype.onBeforeCompile || material.customProgramCacheKey!==THREE.Material.prototype.customProgramCacheKey) {
    throw new Error('Analytic card profile cannot safely compose a preexisting custom shader');
  }
  const clipped=material.clone();
  clipped.onBeforeCompile=shader=>{injectCardClip(shader);stats.colorShaderCompiles++;};
  clipped.customProgramCacheKey=()=> 'morphiv-card-clip-color-v1';
  return clipped;
}
function maskMaterial(material, analyticStats=null) {
  if (material.transparent || material.alphaHash) throw new Error('BLEND/alphaHash is unsupported for binary blocker masks');
  const mask = new THREE.MeshBasicMaterial({map:material.map || null, alphaMap:material.alphaMap || null,
    opacity:material.opacity, alphaTest:material.alphaTest, vertexColors:material.vertexColors,
    side:material.side, depthTest:false, depthWrite:false, blending:THREE.NoBlending, toneMapped:false, fog:false});
  // Reuse Three's real texture sampling, UV transforms, alpha factor, vertex
  // alpha and alpha test. After discard, output a single opaque white value.
  // No material RGB, lighting, occlusion or depth ordering may erase coverage.
  mask.onBeforeCompile = shader => {
    if (analyticStats) {injectCardClip(shader);analyticStats.maskShaderCompiles++;}
    shader.fragmentShader = shader.fragmentShader.replace('#include <alphatest_fragment>',
      '#include <alphatest_fragment>\n diffuseColor = vec4(1.0);');
  };
  mask.customProgramCacheKey = () => analyticStats ? 'edit-blocker-binary-alpha-card-clip-v1' : 'edit-blocker-binary-alpha-v1';
  return mask;
}
function declaresBasisTextures(buffer) {
  if (buffer.byteLength<20) return false;
  const header=new DataView(buffer);
  const jsonLength=header.getUint32(12,true);
  if (header.getUint32(0,true)!==0x46546c67 || header.getUint32(16,true)!==0x4e4f534a || jsonLength>buffer.byteLength-20) return false;
  const json=JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,20,jsonLength)));
  return (json.textures || []).some(texture=>Boolean(texture.extensions?.KHR_texture_basisu));
}
async function load(url, controls, analyticCards=false) {
  const started=performance.now();
  const errorsBefore = window.benchmarkErrors.length;
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco);
  const response = await fetch(url, {cache:'no-store'});
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  const buffer=await response.arrayBuffer();
  const fetched=performance.now();
  const basis=declaresBasisTextures(buffer);
  if (basis) {
    ktx2 ??= new KTX2Loader().setTranscoderPath('/three/examples/jsm/libs/basis/').detectSupport(renderer);
    loader.setKTX2Loader(ktx2);
  }
  let parsed, timer;
  try {
    const parsing=loader.parseAsync(buffer,new URL('.',url).href);
    parsed=await (basis?Promise.race([parsing,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Basis transcode timed out')),90000);})]):parsing);
  }catch(error){if(basis){ktx2?.dispose();ktx2=undefined;}throw error;}finally{clearTimeout(timer);}
  const decoded=performance.now();
  const object = parsed.scene;
  const entries = [], maskMaterials = new Map(), analyticMasks=new Map(),analyticColors=new Map(),textures = new Set(), geometries = new Set(), originals = new Set();
  const nodes = new Map();
  const controlIndex = new Map(controls.map((id,index) => [id,index]));
  const expectedTextures = new Set();
  const materialTextureIndices = new Map();
  const declaredClipPrimitives=(parsed.parser.json.meshes || []).flatMap(mesh=>mesh.primitives || [])
    .filter(primitive=>Number.isInteger(primitive.attributes?.[CARD_SEMANTIC]));
  let analyticStats=null;
  if (analyticCards) analyticStats={enabled:true,researchOnly:true,requiresCustomShader:true,standardGLBEquivalenceClaim:false,
    attribute:CARD_SEMANTIC,shaderAttribute:CARD_ATTRIBUTE,declaredPrimitives:declaredClipPrimitives.length,
    declaredAccessors:new Set(declaredClipPrimitives.map(primitive=>primitive.attributes[CARD_SEMANTIC])).size,attributeDrawables:0,activeDrawables:0,
    decodedActiveCardTriangles:0,decodedOrdinaryTriangles:0,maskShaderCompiles:0,colorShaderCompiles:0,
    maskDrawCalls:0,colorDrawCalls:0,submittedMaskCardTriangles:0,submittedColorCardTriangles:0,
    controls:controls.concat(['<permanent>']).map(id=>({id,decodedActiveCardTriangles:0,activeDrawables:0,maskDrawCalls:0,colorDrawCalls:0}))};
  let alphaMaskDrawables = 0, alphaMaskTexturedDrawables = 0, triangles = 0;
  // Everything here is a static scene sample: validate the actual Three
  // drawables and decoded texture dependencies before measuring anything.
  try {
    if (declaredClipPrimitives.length && !analyticCards) throw new Error(`Custom ${CARD_SEMANTIC} requires analyticCards:true`);
    if (analyticCards && !declaredClipPrimitives.length) throw new Error('Analytic card profile declares no analytic card attributes');
    for (const primitive of declaredClipPrimitives) {
      const accessor=parsed.parser.json.accessors?.[primitive.attributes[CARD_SEMANTIC]];
      if (accessor?.type!=='VEC2' || accessor.componentType!==5126 || accessor.normalized) throw new Error('Analytic clip accessor must be unnormalized FLOAT VEC2');
    }
    object.traverse(node => {
      if (!controlIndex.has(node.name)) return;
      if (nodes.has(node.name)) throw new Error(`Duplicate control node ${node.name}`);
      nodes.set(node.name,node);
    });
    for (const id of controls) if (!nodes.has(id)) throw new Error(`Missing control node ${id}`);
    object.traverseVisible(mesh => {
      if (mesh.isLine || mesh.isPoints || mesh.isSprite) throw new Error('Only triangle meshes are supported');
      if (!mesh.isMesh) return;
      if (mesh.isInstancedMesh || mesh.isSkinnedMesh) throw new Error('Instanced/skinned geometry is unsupported by this static control benchmark');
      const IDs = [];
      for (let node=mesh; node; node=node.parent) if (controlIndex.has(node.name)) IDs.push(controlIndex.get(node.name));
      if (IDs.length > 1) throw new Error('Nested control nodes cannot be partitioned independently');
      const control = IDs.length ? IDs[0] : controls.length;
      const originalMaterial=mesh.material;
      if (!mesh.geometry?.attributes.position?.count) throw new Error('Empty mesh position attribute');
      const cardInfo=cardGeometryInfo(mesh.geometry,analyticCards);
      const active=Boolean(cardInfo?.cards);
      if (cardInfo) {
        analyticStats.attributeDrawables++;
        analyticStats.decodedActiveCardTriangles+=cardInfo.cards;
        analyticStats.decodedOrdinaryTriangles+=cardInfo.ordinaryTriangles;
      }
      if (active) {
        if (Array.isArray(originalMaterial) || mesh.geometry.groups.length || Object.keys(mesh.geometry.morphAttributes).length) throw new Error('Analytic card draw requires a single static primitive');
        analyticStats.activeDrawables++;
        analyticStats.controls[control].activeDrawables++;
        analyticStats.controls[control].decodedActiveCardTriangles+=cardInfo.cards;
      }
      const materials = Array.isArray(originalMaterial) ? originalMaterial : [originalMaterial];
      const masks = materials.map(material => {
        if (!material) throw new Error('Missing draw material');
        originals.add(material);
        const materialIndex = parsed.parser.associations.get(material)?.materials;
        const definition = parsed.parser.json.materials?.[materialIndex];
        if (definition?.alphaMode === 'BLEND' || material.transparent) throw new Error('GLTF BLEND is unsupported for exact binary blocker masks');
        if (material.transmission > 0) throw new Error('Optical transmission is unsupported for exact binary blocker masks');
        if (active && definition?.alphaMode!=='MASK' && !(material.alphaTest>0)) throw new Error('Analytic cards require an alpha MASK material');
        if (definition?.alphaMode === 'MASK' || material.alphaTest > 0) {
          alphaMaskDrawables++;
          if (material.map || material.alphaMap) alphaMaskTexturedDrawables++;
        }
        const expectedForMaterial=new Set();
        function inspect(value) {
          if (!value || typeof value !== 'object') return;
          for (const [name,child] of Object.entries(value)) {
            if (/Texture$/.test(name) && Number.isInteger(child?.index)) {
              expectedTextures.add(child.index);
              expectedForMaterial.add(child.index);
            }
            else inspect(child);
          }
        }
        inspect(definition);
        materialTextureIndices.set(material,expectedForMaterial);
        for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
        const cache=active ? analyticMasks : maskMaterials;
        if (!cache.has(material)) cache.set(material,maskMaterial(material,active ? analyticStats : null));
        return cache.get(material);
      });
      let color=originalMaterial;
      let originalBefore,originalAfter;
      if (active) {
        if (!analyticColors.has(originalMaterial)) analyticColors.set(originalMaterial,analyticColorMaterial(originalMaterial,analyticStats));
        color=analyticColors.get(originalMaterial);
        // Three's onAfterRender follows renderBufferDirect. Count the renderer's
        // actual call-counter increment, rather than just planned mesh visits.
        originalBefore=mesh.onBeforeRender;originalAfter=mesh.onAfterRender;
        let callsBefore=0;
        mesh.onBeforeRender=function(...args) {
          originalBefore.apply(this,args);callsBefore=args[0].info.render.calls;
        };
        mesh.onAfterRender=function(...args) {
          originalAfter.apply(this,args);
          const calls=args[0].info.render.calls-callsBefore;
          if (calls<=0) return;
          if (args[4]===masks[0]) {
            analyticStats.maskDrawCalls+=calls;analyticStats.submittedMaskCardTriangles+=cardInfo.cards*calls;analyticStats.controls[control].maskDrawCalls+=calls;
          } else if (args[4]===color) {
            analyticStats.colorDrawCalls+=calls;analyticStats.submittedColorCardTriangles+=cardInfo.cards*calls;analyticStats.controls[control].colorDrawCalls+=calls;
          } else throw new Error('An analytic card primitive drew without its clip shader');
        };
      }
      geometries.add(mesh.geometry);
      triangles += (mesh.geometry.index?.count || mesh.geometry.attributes.position.count)/3;
      entries.push({mesh, control, layers:mesh.layers.mask, materials:color,originalMaterial,originalBefore,originalAfter,
        mask:Array.isArray(originalMaterial) ? masks : masks[0]});
    });
    if (!entries.length || !triangles) throw new Error('No triangle drawables');
    if (analyticCards && (!analyticStats.activeDrawables || !analyticStats.decodedActiveCardTriangles)) throw new Error('Analytic card profile has no decoded active card triangles');
    for (const [index,id] of controls.entries()) if (!entries.some(entry=>entry.control===index)) throw new Error(`Control ${id} has no triangle drawables`);
    for (const [index,texture] of Array.from(textures).entries()) {
      const image = texture.source?.data;
      if (!(image?.width > 0 && image?.height > 0)) throw new Error(`Material texture ${index} did not decode`);
    }
    const textureDependencies=new Map();
    for (const index of expectedTextures) {
      const texture = await parsed.parser.getDependency('texture',index);
      if (!(texture?.source?.data?.width > 0 && texture.source.data.height > 0)) throw new Error(`Declared material texture ${index} did not decode`);
      textureDependencies.set(index,texture);
    }
    for (const [material,indices] of materialTextureIndices) {
      const boundTextures=Object.values(material).filter(value=>value?.isTexture);
      for (const index of indices) {
        const dependency=textureDependencies.get(index);
        // Texture transforms and UV channels may clone the Texture but share its
        // decoded source. Verify that the actual material binds that source.
        if (!boundTextures.some(texture=>texture.source===dependency.source || texture.source.data===dependency.source.data)) {
          throw new Error(`Declared texture ${index} is missing from its rendered material`);
        }
      }
    }
    if (expectedTextures.size && !textures.size) throw new Error('Declared textures missing from rendered materials');
    assertPageErrors(errorsBefore);
    const validated=performance.now();
    const json=parsed.parser.json;
    return {object, entries, nodes, controls, loadStartedAt:started, stats:{meshDrawables:entries.length, triangles, decodedTextures:textures.size,
      expectedTextures:expectedTextures.size, alphaMaskDrawables, alphaMaskTexturedDrawables,
      decodedImageDimensions:[...new Set([...textures].map(texture=>`${texture.source.data.width}x${texture.source.data.height}`))],
      uniqueDecodedSources:new Set([...textures].map(texture=>texture.source.data)).size,
      textureInventory:[...textures].map(texture=>({mimeType:texture.userData.mimeType || null,width:texture.source.data.width,
        height:texture.source.data.height,generateMipmaps:texture.generateMipmaps,minFilter:texture.minFilter,colorSpace:texture.colorSpace,
        isCompressedTexture:texture.isCompressedTexture===true,format:texture.format,type:texture.type,
        decodedMipLevels:texture.mipmaps.length,decodedMipBytes:texture.mipmaps.reduce((sum,mip)=>sum+(mip.data?.byteLength || 0),0)})),
      declaredImages:(json.images || []).map(image=>({mimeType:image.mimeType || null,bufferViewBytes:json.bufferViews?.[image.bufferView]?.byteLength ?? null})),
      extensionsUsed:json.extensionsUsed || [],extensionsRequired:json.extensionsRequired || [],
      loadTiming:{bytes:buffer.byteLength,fetchMs:fetched-started,parseDecodeMs:decoded-fetched,validationMs:validated-decoded,
        readyMs:validated-started},
      animationClips:parsed.animations.length,...(analyticStats ? {analyticCards:analyticStats} : {})}, dispose};
  } catch (error) { dispose(); throw error; }
  function dispose() {
    scene.remove(object);
    for (const entry of entries) {
      entry.mesh.material=entry.originalMaterial;entry.mesh.layers.mask=entry.layers;
      if (entry.originalBefore) {entry.mesh.onBeforeRender=entry.originalBefore;entry.mesh.onAfterRender=entry.originalAfter;}
    }
    for (const geometry of geometries) geometry.dispose();
    for (const texture of textures) texture.dispose();
    for (const material of originals) material.dispose();
    for (const material of maskMaterials.values()) material.dispose();
    for (const material of analyticMasks.values()) material.dispose();
    for (const material of analyticColors.values()) material.dispose();
    renderer.renderLists.dispose();
  }
}
function activate(model) { scene.add(model.object); }
function deactivate(model) { scene.remove(model.object); }
function choose(model, predicate, masks) {
  if (model.batchChoose) return model.batchChoose(predicate,masks);
  for (const entry of model.entries) {
    entry.mesh.layers.mask = predicate(entry.control) ? entry.layers : 0;
    entry.mesh.material = masks ? entry.mask : entry.materials;
  }
}
function maskPixels(model, predicate) {
  choose(model,predicate,true);
  scene.background = black;
  const pixels = new Uint8Array(resolution * resolution * 4);
  renderer.setRenderTarget(target);
  renderer.render(scene,camera);
  renderer.readRenderTargetPixels(target,0,0,resolution,resolution,pixels);
  renderer.setRenderTarget(null);
  checkGL('mask read');
  const mask = new Uint8Array(resolution * resolution);
  let foreground = 0;
  for (let i=0; i<mask.length; i++) {
    const red = pixels[i*4];
    if (red !== 0 && red !== 255) throw new Error(`Nonbinary coverage value ${red}`);
    mask[i] = Number(red > 0);
    foreground += mask[i];
  }
  return {mask,foreground};
}
function blockers(model, view, sourceFrame, closeFrame, omittedControl = null) {
  aim(view,sourceFrame,closeFrame);
  activate(model);
  try {
    const codes = new Uint16Array(resolution * resolution);
    const partCoverage = [];
    for (let part=0; part<=model.controls.length; part++) {
      const {mask,foreground} = maskPixels(model,control => control === part && control !== omittedControl);
      partCoverage.push(foreground);
      for (let i=0; i<codes.length; i++) if (mask[i]) codes[i] |= 1<<part;
    }
    // A real all-parts render is an independent check on the per-mask union.
    const combined = maskPixels(model,control=>control!==omittedControl);
    for (let i=0; i<codes.length; i++) if (Boolean(codes[i]) !== Boolean(combined.mask[i])) throw new Error('Independent blocker OR did not reproduce rendered full coverage');
    if (!combined.foreground && omittedControl===null) throw new Error('No rendered model coverage');
    return {codes,partCoverage,foreground:combined.foreground};
  } finally { deactivate(model); }
}
function zeta(histogram, n) {
  for (let b=0;b<n;b++) for (let h=0;h<histogram.length;h++) if (h & (1<<b)) histogram[h] += histogram[h^(1<<b)];
  return histogram;
}
// At each screen sample record a joint histogram of reference and candidate
// blockers. A permanent blocker makes the pixel background-invisible for
// *every* edit. Otherwise, subset zeta yields the number of pixels visible
// after hiding H. Intersection uses the union of the two blocker sets. The
// A+B-2(A∩B) identity therefore measures exact XOR for every hide subset,
// including previously empty pixels and newly revealed background separately.
function compareRegion(a,b,n,x0,y0,x1,y1) {
  const permanent=1<<n, count=permanent;
  const hist = Array.from({length:6},()=>new Uint32Array(count));
  let occupied=0;
  for (let y=y0;y<y1;y++) for (let x=x0;x<x1;x++) {
    const i=y*resolution+x, r=a[i], c=b[i];
    if (!(r || c)) continue;
    occupied++;
    if (!(r & permanent)) hist[0][r]++;
    if (!(c & permanent)) hist[1][c]++;
    if (!((r|c) & permanent)) hist[2][r|c]++;
    if (r && !(r & permanent)) hist[3][r]++;
    if (c && !(c & permanent)) hist[4][c]++;
    if (r && c && !((r|c) & permanent)) hist[5][r|c]++;
  }
  for (const histogram of hist) zeta(histogram,n);
  const rows = [];
  for (let hide=0;hide<count;hide++) {
    const visibleXor = hist[0][hide]+hist[1][hide]-2*hist[2][hide];
    const revealedXor = hist[3][hide]+hist[4][hide]-2*hist[5][hide];
    const revealedUnion=hist[3][hide]+hist[4][hide]-hist[5][hide];
    rows.push({hide,visibleXor,revealedXor,revealedUnion,revealedIoU:revealedUnion ? hist[5][hide]/revealedUnion : null,
      disagreement:occupied ? Math.max(visibleXor,revealedXor)/occupied : 0,
      referenceVisible:hist[0][hide],candidateVisible:hist[1][hide],referenceRevealed:hist[3][hide],candidateRevealed:hist[4][hide]});
  }
  const worst = rows.reduce((best,row)=>row.disagreement>best.disagreement ? row : best,rows[0]);
  return {occupied,worst,rows};
}
function revealGate(rows,thresholds) {
  const supported=rows.filter(row=>row.revealedUnion>=thresholds.minRevealPixels);
  const tiny=rows.filter(row=>row.revealedUnion>0 && row.revealedUnion<thresholds.minRevealPixels);
  const worst=supported.reduce((value,row)=>!value || row.revealedIoU<value.revealedIoU ? row : value,null);
  return {tested:supported.length,tinyCases:tiny.length,tinyWorstXor:Math.max(0,...tiny.map(row=>row.revealedXor)),
    worst,pass:!worst || worst.revealedIoU>=thresholds.revealedIoU};
}
function compareBlockers(ref,candidate,controls,thresholds) {
  const n=controls.length;
  const global=compareRegion(ref.codes,candidate.codes,n,0,0,resolution,resolution);
  const tiles=[], sparse=[];
  const tileSize=Math.ceil(resolution/8);
  for (let y=0;y<resolution;y+=tileSize) for (let x=0;x<resolution;x+=tileSize) {
    const bounds={x0:x,y0:y,x1:Math.min(x+tileSize,resolution),y1:Math.min(y+tileSize,resolution)};
    const tile=compareRegion(ref.codes,candidate.codes,n,bounds.x0,bounds.y0,bounds.x1,bounds.y1);
    if (!tile.occupied) continue;
    const summary={x,y:resolution-bounds.y1,occupied:tile.occupied,...tile.worst,revealGate:revealGate(tile.rows,thresholds)};
    if (tile.occupied<thresholds.minTilePixels) {
      const mismatch=Math.max(...tile.rows.map(row=>Math.max(row.visibleXor,row.revealedXor)));
      sparse.push({...summary,mismatch,pass:mismatch<thresholds.sparseCoverageMismatch});
    } else {
      tiles.push({...summary,pass:tile.worst.disagreement<=thresholds.localDisagreement && summary.revealGate.pass});
    }
  }
  tiles.sort((a,b)=>b.disagreement-a.disagreement);
  sparse.sort((a,b)=>b.mismatch-a.mismatch);
  if (!tiles.length && !sparse.length) throw new Error('No occupied visibility tiles for local gate');
  const controlStats=controls.concat(['<permanent>']).map((id,index)=>{
    const bit=1<<index;
    let referencePixels=0,candidatePixels=0,intersection=0,union=0;
    for (let i=0;i<ref.codes.length;i++) {
      const a=Boolean(ref.codes[i]&bit), b=Boolean(candidate.codes[i]&bit);
      referencePixels+=Number(a); candidatePixels+=Number(b); intersection+=Number(a&&b); union+=Number(a||b);
    }
    const iou=union ? intersection/union : null;
    return {id,referencePixels,candidatePixels,intersection,union,disagreementPixels:union-intersection,iou,
      pass:iou===null || iou>=thresholds.controlIoU};
  }).sort((a,b)=>b.disagreementPixels-a.disagreementPixels);
  const hidden=row=>controls.filter((_,index)=>row.hide&(1<<index));
  const decorate=row=>row ? {...row,hiddenControls:hidden(row),...(row.revealGate ? {revealGate:decorateGate(row.revealGate)} : {})} : null;
  const decorateGate=gate=>({...gate,worst:decorate(gate.worst)});
  const globalReveal=decorateGate(revealGate(global.rows,thresholds));
  const controlsPass=controlStats.every(item=>item.pass);
  const localRevealPass=tiles.every(tile=>tile.revealGate.pass);
  const sparsePass=sparse.every(tile=>tile.pass);
  const localPass=tiles.every(tile=>tile.pass) && sparsePass;
  return {globalOccupied:global.occupied,globalWorst:decorate(global.worst),localWorst:decorate(tiles[0]),
    globalHideSubsets:global.rows.map(decorate),testedTiles:tiles.length,sparseTiles:sparse.length,minTilePixels:thresholds.minTilePixels,tileSize,
    worstTiles:tiles.slice(0,8).map(decorate),failedTiles:tiles.filter(tile=>!tile.pass).map(decorate),
    sparseWorst:decorate(sparse[0]),sparseFailedTiles:sparse.filter(tile=>!tile.pass).map(decorate),
    globalReveal,localRevealPass,localTinyRevealCases:[...tiles,...sparse].reduce((sum,tile)=>sum+tile.revealGate.tinyCases,0),
    localTinyRevealWorstXor:Math.max(0,...[...tiles,...sparse].map(tile=>tile.revealGate.tinyWorstXor)),
    controlStats,controlsPass,sparsePass,localPass,
    pass:global.worst.disagreement<=thresholds.globalDisagreement && globalReveal.pass && controlsPass && localPass};
}
function renderColor(model,hidden) {
  const visible = control => !hidden.includes(control);
  const mask = maskPixels(model,visible);
  choose(model,visible,false);
  scene.background = background;
  renderer.render(scene,camera);
  const rgba = new Uint8Array(resolution*resolution*4);
  gl.readPixels(0,0,resolution,resolution,gl.RGBA,gl.UNSIGNED_BYTE,rgba);
  checkGL('color read');
  const {calls,triangles} = renderer.info.render;
  if (mask.foreground && (!calls || !triangles)) throw new Error('Covered pixels without actual triangle draw calls');
  return {...mask,rgba,calls,triangles};
}
function colorRegion(a,b,x0,y0,x1,y1) {
  let union=0,intersection=0,absolute=0,changed=0;
  for (let y=y0;y<y1;y++) for (let x=x0;x<x1;x++) {
    const i=y*resolution+x;
    if (!(a.mask[i] || b.mask[i])) continue;
    union++;
    intersection+=Number(Boolean(a.mask[i] && b.mask[i]));
    let changedHere=false;
    for (let c=0;c<3;c++) {
      const diff=Math.abs(a.rgba[i*4+c]-b.rgba[i*4+c]);
      absolute+=diff;changedHere ||= diff>0;
    }
    changed+=Number(changedHere);
  }
  const mae=union ? absolute/(union*3) : 0, iou=union ? intersection/union : 1;
  return {union,intersection,coverageXor:union-intersection,absolute,changed,mae,iou};
}
function summarizeTiming(samplesMs) {
  if (!samplesMs.length) return null;
  const sorted=[...samplesMs].sort((a,b)=>a-b);
  const middle=Math.floor(sorted.length/2);
  return {samples:sorted.length,medianMs:sorted.length%2 ? sorted[middle] : (sorted[middle-1]+sorted[middle])/2,
    minMs:sorted[0],maxMs:sorted.at(-1),samplesMs};
}
function prepareBeauty(model,view,sourceFrame,closeFrame,hidden) {
  aim(view,sourceFrame,closeFrame);
  choose(model,control=>!hidden.includes(control),false);
  scene.background=background;
  renderer.setRenderTarget(null);
}
function firstUsableFrame(model,sourceFrame,options) {
  const size=options.timingResolutions[0];
  renderer.setSize(size,size,false);
  activate(model);
  try {
    prepareBeauty(model,DELIVERY_COLOR_VIEWS[0],sourceFrame,null,[]);
    gl.finish();
    const start=performance.now();
    renderer.render(scene,camera);
    const submitted=performance.now();
    gl.finish();
    const completed=performance.now();
    checkGL('first usable beauty draw');
    const {calls,triangles}=renderer.info.render;
    if (!calls || !triangles) throw new Error('No first usable triangle draw');
    Object.assign(model.stats.loadTiming,{firstDrawResolution:size,firstDrawView:DELIVERY_COLOR_VIEWS[0].id,
      firstDrawSubmissionMs:submitted-start,firstDrawCompletionMs:completed-start,firstUsableFrameMs:completed-model.loadStartedAt,
      firstDrawCalls:calls,firstDrawTriangles:triangles,contextTexturesAfterFirstDraw:renderer.info.memory.textures});
  } finally {deactivate(model);renderer.setSize(resolution,resolution,false);}
}
// Queries may become available only on a later browser task, even after a
// finish. Wait for each role before submitting the next, preventing queued
// batches from biasing later positions in the randomized order.
async function collectGpuRound(queries) {
  const deadline=performance.now()+2000;
  while (true) {
    if (gl.getParameter(gpuTimer.GPU_DISJOINT_EXT)) return 'disjoint';
    if (queries.every(query=>gl.getQueryParameter(query,gl.QUERY_RESULT_AVAILABLE))) {
      const values=queries.map(query=>gl.getQueryParameter(query,gl.QUERY_RESULT)/1e6);
      if (gl.getParameter(gpuTimer.GPU_DISJOINT_EXT)) return 'disjoint';
      return values.every(value=>Number.isFinite(value) && value>0) ? values : 'invalid-query-result';
    }
    if (performance.now()>=deadline) return 'query-timeout';
    await new Promise(resolve=>setTimeout(resolve,4));
  }
}
async function matchedRenderRun(reference,candidate,size,view,sourceFrame,closeFrame,state,options) {
  const models={reference,candidate,referenceRepeat:reference};
  const roles=Object.keys(models);
  const orders=[['reference','candidate','referenceRepeat'],['candidate','referenceRepeat','reference'],
    ['referenceRepeat','reference','candidate'],['referenceRepeat','candidate','reference'],
    ['reference','referenceRepeat','candidate'],['candidate','reference','referenceRepeat']];
  const rows=Object.fromEntries(roles.map(role=>[role,[]]));
  const rejectedGpuRounds=[];
  const frames=options.timingFramesPerBatch;
  let useGpu=Boolean(gpuTimer);
  renderer.setSize(size,size,false);
  function drawBatch(model,count,query=null) {
    activate(model);
    try {
      // State selection, including a custom index rebuild, is outside the steady
      // render batch. It is also measured independently on actual edit changes.
      prepareBeauty(model,view,sourceFrame,closeFrame,state.hidden);
      if (query) gl.beginQuery(gpuTimer.TIME_ELAPSED_EXT,query);
      const start=performance.now();
      try {
        for (let index=0;index<count;index++) renderer.render(scene,camera);
      } finally {
        if (query) gl.endQuery(gpuTimer.TIME_ELAPSED_EXT);
      }
      const submitted=performance.now();
      gl.finish();
      const completed=performance.now();
      checkGL('timed beauty batch');
      const {calls,triangles}=renderer.info.render;
      if (!state.hidden.length && (!calls || !triangles)) throw new Error('No timed geometry draw');
      return {submissionMs:(submitted-start)/count,completionMs:(completed-start)/count,calls,triangles,gpuMs:null};
    } finally {deactivate(model);}
  }
  try {
    // Both paths have uploaded geometry/textures and compiled beauty shaders at
    // this exact resolution and selected state before any recorded round.
    drawBatch(reference,3);drawBatch(candidate,3);
    for (let round=0;round<options.timingRounds;round++) {
      const order=orders[round%orders.length];
      const queries=[];
      const measured=[];
      const gpuValues=[];
      let gpuFailure=null;
      const preDisjoint=useGpu && gl.getParameter(gpuTimer.GPU_DISJOINT_EXT);
      const useRoundGpu=useGpu && !preDisjoint;
      if (preDisjoint) rejectedGpuRounds.push({round,reason:'disjoint-before-round'});
      try {
        for (const role of order) {
          const query=useRoundGpu ? gl.createQuery() : null;
          if (useRoundGpu && !query) throw new Error('GPU timer query allocation failed');
          if (query) queries.push(query);
          const row=drawBatch(models[role],frames,query);
          rows[role].push(row);
          measured.push(row);
          if (query) {
            const result=await collectGpuRound([query]);
            if (Array.isArray(result)) gpuValues.push(result[0]);
            else {gpuFailure ??= result;gpuValues.push(null);}
          }
        }
        if (useRoundGpu) {
          if (gl.getParameter(gpuTimer.GPU_DISJOINT_EXT)) gpuFailure ??= 'disjoint-after-round';
          if (!gpuFailure) gpuValues.forEach((value,index)=>{measured[index].gpuMs=value/frames;});
          else {
            rejectedGpuRounds.push({round,reason:gpuFailure});
            if (gpuFailure==='query-timeout') useGpu=false;
          }
        }
      } finally {for (const query of queries) gl.deleteQuery(query);}
    }
    const summarize=values=>{
      if (values.some(row=>row.calls!==values[0].calls || row.triangles!==values[0].triangles)) throw new Error('Timed draw counters changed across steady batches');
      return {calls:values[0].calls,triangles:values[0].triangles,submission:summarizeTiming(values.map(row=>row.submissionMs)),
        completion:summarizeTiming(values.map(row=>row.completionMs)),gpu:summarizeTiming(values.filter(row=>row.gpuMs!==null).map(row=>row.gpuMs))};
    };
    const ratios=(role,key)=>{
      const summary=summarizeTiming(rows.reference.flatMap((row,index)=>{
        const numerator=row[key],denominator=rows[role][index][key];
        return numerator>0 && denominator>0 ? [numerator/denominator] : [];
      }));
      return summary && {samples:summary.samples,median:summary.medianMs,min:summary.minMs,max:summary.maxMs,samplesRatio:summary.samplesMs};
    };
    const pairedRatios=Object.fromEntries(['candidate','referenceRepeat'].map(role=>[role,{
      submission:ratios(role,'submissionMs'),completion:ratios(role,'completionMs'),gpu:ratios(role,'gpuMs')}]));
    return {view:view.id,state:state.id,hiddenControls:state.hidden.map(index=>reference.controls[index]),resolution:size,
      framesPerBatch:frames,rounds:options.timingRounds,roundOrder:Array.from({length:options.timingRounds},(_,index)=>orders[index%orders.length]),
      gpuTimerStatus:{extensionAvailable:Boolean(gpuTimer),validPairedRounds:rows.reference.filter(row=>row.gpuMs!==null).length,rejectedRounds:rejectedGpuRounds},
      ...Object.fromEntries(roles.map(role=>[role,summarize(rows[role])])),pairedRatios};
  } finally {renderer.setSize(resolution,resolution,false);}
}
function editTransitionTiming(model,view,sourceFrame,closeFrame,hidden,options) {
  activate(model);
  try {
    prepareBeauty(model,view,sourceFrame,closeFrame,[]);
    renderer.render(scene,camera);
    gl.finish();
    const samples={hide:[],reveal:[]};
    for (let index=0;index<options.timingRounds;index++) {
      for (const [kind,selection] of [['hide',hidden],['reveal',[]]]) {
        const start=performance.now();
        choose(model,control=>!selection.includes(control),false);
        const selected=performance.now();
        renderer.render(scene,camera);
        gl.finish();
        const completed=performance.now();
        checkGL('edit transition draw');
        const {calls,triangles}=renderer.info.render;
        samples[kind].push({selectionMs:selected-start,completionMs:completed-start,calls,triangles});
      }
    }
    return Object.fromEntries(Object.entries(samples).map(([kind,values])=>[kind,{selection:summarizeTiming(values.map(row=>row.selectionMs)),
      completion:summarizeTiming(values.map(row=>row.completionMs)),calls:values[0].calls,triangles:values[0].triangles}]));
  } finally {deactivate(model);}
}
async function matchedRenderTiming(reference,candidate,sourceFrame,closeFrame,states,options) {
  const view=DELIVERY_COLOR_VIEWS[0];
  const runs=[];
  for (const size of options.timingResolutions) {
    for (const state of states) runs.push(await matchedRenderRun(reference,candidate,size,view,sourceFrame,closeFrame,state,options));
  }
  const editTransitions=[];
  if (states.length>1) {
    for (const size of options.timingResolutions) {
      renderer.setSize(size,size,false);
      try {
        editTransitions.push({resolution:size,view:view.id,hiddenControls:states[1].hidden.map(index=>reference.controls[index]),
          reference:editTransitionTiming(reference,view,sourceFrame,closeFrame,states[1].hidden,options),
          candidate:editTransitionTiming(candidate,view,sourceFrame,closeFrame,states[1].hidden,options)});
      } finally {renderer.setSize(resolution,resolution,false);}
    }
  }
  return {version:2,method:'balanced warm beauty batches, no pixel readback; completion synchronized once per batch; GPU elapsed query where valid',runs,editTransitions};
}
function compareColor(a,b,thresholds) {
  const global=colorRegion(a,b,0,0,resolution,resolution);
  const tested=[],sparse=[];
  const tileSize=Math.ceil(resolution/8);
  for (let y=0;y<resolution;y+=tileSize) for (let x=0;x<resolution;x+=tileSize) {
    const x1=Math.min(x+tileSize,resolution),y1=Math.min(y+tileSize,resolution);
    const tile={x,y:resolution-y1,...colorRegion(a,b,x,y,x1,y1)};
    if (!tile.union) continue;
    if (tile.union<thresholds.minTilePixels) sparse.push({...tile,pass:tile.coverageXor<thresholds.sparseCoverageMismatch});
    else tested.push({...tile,pass:tile.mae<=thresholds.localColorMAE && tile.iou>=thresholds.localColorIoU});
  }
  const maeWorst=tested.reduce((best,tile)=>!best || tile.mae>best.mae ? tile : best,null);
  const iouWorst=tested.reduce((best,tile)=>!best || tile.iou<best.iou ? tile : best,null);
  const sparseWorst=sparse.reduce((best,tile)=>!best || tile.coverageXor>best.coverageXor ? tile : best,null);
  const localPass=tested.every(tile=>tile.pass) && sparse.every(tile=>tile.pass);
  const {union,intersection,mae,iou,changed,coverageXor,absolute}=global;
  return {referenceForeground:a.foreground,candidateForeground:b.foreground,foregroundUnion:union,foregroundIntersection:intersection,
    changedForegroundPixels:changed,coverageXor,absoluteChannelError: absolute,noForegroundEvidence:union===0,
    foregroundMeanAbsoluteChannelError:mae,foregroundMAE01:mae/255,foregroundIoU:iou,
    local:{testedTiles:tested.length,sparseTiles:sparse.length,tileSize,worstMAE:maeWorst,worstIoU:iouWorst,
      sparseWorst,failedTiles:tested.filter(tile=>!tile.pass),sparseFailedTiles:sparse.filter(tile=>!tile.pass),pass:localPass},
    drawCalls:b.calls,triangles:b.triangles,pass:mae<=thresholds.foregroundMAE && iou>=thresholds.foregroundIoU && localPass};
}
function makeSheet(columns) {
  const width = resolution * columns.length;
  const canvas=document.createElement('canvas'); canvas.width=width; canvas.height=32+(resolution+24)*2;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#18212a';ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.font='13px sans-serif';ctx.fillStyle='#e8f1f5';
  columns.forEach((column,i)=>ctx.fillText(column, i*resolution+5,20));
  return {canvas,ctx, row(row,label){ctx.fillStyle='#e8f1f5';ctx.fillText(label,5,32+row*(resolution+24)+16);},
    draw(row,column,rgba){
      const flipped=new Uint8ClampedArray(rgba.length), stride=resolution*4;
      for(let y=0;y<resolution;y++) flipped.set(rgba.subarray(y*stride,(y+1)*stride),(resolution-1-y)*stride);
      ctx.putImageData(new ImageData(flipped,resolution,resolution),column*resolution,32+row*(resolution+24)+24);
    },
    png(){return canvas.toDataURL('image/png').split(',')[1];}};
}
function colorSamples(model,sourceFrame,closeFrame,states,views,{allowEmptyBaseline=false}={}) {
  const samples=[];
  activate(model);
  try {
    for (const view of views) {
      aim(view,sourceFrame,closeFrame);
      for (const state of states) {
        const pixels=renderColor(model,state.hidden);
        if (!allowEmptyBaseline && !state.hidden.length && !pixels.foreground) throw new Error(`No baseline foreground for ${view.id}`);
        samples.push({view:view.id,state:state.id,hidden:state.hidden,...pixels});
      }
    }
    return samples;
  } finally { deactivate(model); }
}
function colorComparisons(reference,samples,controls,thresholds) {
  return samples.map((sample,index)=>({view:sample.view,state:sample.state,hiddenControls:sample.hidden.map(i=>controls[i]),
    ...compareColor(reference[index],sample,thresholds)}));
}
function rankControlCoverage(blockerSamples,n) {
  return Array.from({length:n},(_,index)=>({index,pixels:blockerSamples.reduce((sum,data)=>sum+data.partCoverage[index],0)}))
    .sort((a,b)=>b.pixels-a.pixels);
}
function frameData(f) {return {center:f.center.toArray(),radius:f.radius};}
function textureEvidence(model) {return model.stats;}
function encodeBlockers(view,sample) {
  const bytes=new Uint8Array(sample.codes.length*2), dv=new DataView(bytes.buffer);
  for(let i=0;i<sample.codes.length;i++) dv.setUint16(i*2,sample.codes[i],true);
  let binary='';
  for(let i=0;i<bytes.length;i+=16384) binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return {view:view.id,base64:btoa(binary)};
}

window.benchmarkModel = async (input,options) => {
  const errorsBefore=window.benchmarkErrors.length;
  resolution=options.resolution;
  renderer.setSize(resolution,resolution,false);
  target?.dispose();
  target=new THREE.WebGLRenderTarget(resolution,resolution,{depthBuffer:false,stencilBuffer:false});
  const thresholds=options.thresholds;
  const controls=input.controls;
  const viewSets={training:[VISIBILITY_VIEWS,TRAINING_COLOR_VIEWS],heldout:[HELDOUT_VISIBILITY_VIEWS,HELDOUT_COLOR_VIEWS],
    confirmation:[CONFIRMATION_VISIBILITY_VIEWS,CONFIRMATION_COLOR_VIEWS],challenge:[CHALLENGE_VISIBILITY_VIEWS,CHALLENGE_COLOR_VIEWS],
    delivery:[DELIVERY_VISIBILITY_VIEWS,DELIVERY_COLOR_VIEWS],macro:[CHALLENGE_VISIBILITY_VIEWS,MACRO_COLOR_VIEWS],
    all:[[...VISIBILITY_VIEWS,...HELDOUT_VISIBILITY_VIEWS,...CONFIRMATION_VISIBILITY_VIEWS],[...TRAINING_COLOR_VIEWS,...HELDOUT_COLOR_VIEWS,...CONFIRMATION_COLOR_VIEWS]]};
  const [visibilityViews,colorViews]=viewSets[options.viewSet];
  const output={id:input.id,controls,visibilityViews,colorViews,thresholds,profiles:[],contactSheets:[]};
  let original, reference;
  try {
    original=await load(input.original,[]);
    const sourceFrame=frame(original.object);
    if (options.measureTiming) firstUsableFrame(original,sourceFrame,options);
    reference=await load(input.reference,controls);
    if (options.measureTiming) firstUsableFrame(reference,sourceFrame,options);
    output.sourceFrame=frameData(sourceFrame);
    output.original=textureEvidence(original); output.reference=textureEvidence(reference);
    const refBlockers=visibilityViews.map(view=>blockers(reference,view,sourceFrame));
    output.referenceMasks=visibilityViews.map((view,index)=>encodeBlockers(view,refBlockers[index]));
    const trainingBlockers=['training','all'].includes(options.viewSet) ? refBlockers.slice(0,VISIBILITY_VIEWS.length) : VISIBILITY_VIEWS.map(view=>blockers(reference,view,sourceFrame));
    const ranked=rankControlCoverage(trainingBlockers,controls.length);
    const unseen=ranked.filter(item=>!item.pixels).map(item=>controls[item.index]);
    output.controlCoverage=ranked.map(item=>({id:controls[item.index],pixels:item.pixels}));
    if (unseen.length) throw new Error(`Controls never covered in any sampled view: ${unseen.join(', ')}`);
    const first=ranked[0].index, second=ranked[1]?.index;
    const closeFrame=frame(reference.nodes.get(controls[first]));
    // A model may have controls much smaller than a useful camera crop; retain
    // the reference control center but clamp the minimum crop to the source scale.
    closeFrame.radius=Math.max(closeFrame.radius,sourceFrame.radius*0.20);
    output.closeFrame=frameData(closeFrame);
    if(options.viewSet==='macro') {
      closeFrame.macro=macroFrame(reference,sourceFrame);
      output.macroFrame=frameData(closeFrame.macro);
    }
    const states=[{id:'baseline',hidden:[]},{id:'hide-first',hidden:[first]}];
    const selectedPairs=[];
    if (second!==undefined) {
      states.push({id:'hide-second',hidden:[first,second]},{id:'reveal-first',hidden:[second]});
      selectedPairs.push([first,second]);
    } else states.push({id:'reveal-first',hidden:[]});
    for (const {index} of ranked.slice(2)) states.push({id:`hide-control-${index}`,hidden:[index]});
    if (ranked.length>2) {
      const last=ranked[ranked.length-1].index;
      states.push({id:'hide-pair-anchor',hidden:[first]},{id:'hide-pair-low-coverage',hidden:[first,last]},
        {id:'reveal-pair-anchor',hidden:[last]});
      selectedPairs.push([first,last]);
    }
    output.multipleControlsTested=selectedPairs.length>0;
    output.selectedColorPairs=selectedPairs.map(pair=>pair.map(index=>controls[index]));
    output.editSequence=states.map(state=>({id:state.id,hiddenControls:state.hidden.map(i=>controls[i])}));
    const originalSamples=colorSamples(original,sourceFrame,closeFrame,[states[0]],colorViews);
    original.dispose();original=null;
    // Independently reload the exact raw GLB and repeat every baseline capture.
    // Repeat fidelity has an exact threshold and cannot excuse partition drift.
    original=await load(input.original,[]);
    if (options.measureTiming) {
      firstUsableFrame(original,sourceFrame,options);
      output.rawRepeatLoadTiming=original.stats.loadTiming;
    }
    const repeated=colorSamples(original,sourceFrame,closeFrame,[states[0]],colorViews);
    const repeatThreshold={...thresholds,foregroundMAE:0,foregroundIoU:1};
    output.rawRepeat=colorComparisons(originalSamples,repeated,controls,repeatThreshold);
    output.rawRepeatPass=output.rawRepeat.every(record=>record.pass);
    const repeatSheet=makeSheet(colorViews.map(view=>view.id));
    repeatSheet.row(0,'Original source');repeatSheet.row(1,'Independently reloaded source');
    for (const index of colorViews.keys()) {
      repeatSheet.draw(0,index,originalSamples[index].rgba);repeatSheet.draw(1,index,repeated[index].rgba);
    }
    output.contactSheets.push({profile:'<raw-repeat>',view:'baseline',png:repeatSheet.png()});
    original.dispose();original=null;
    const refSamples=colorSamples(reference,sourceFrame,closeFrame,states,colorViews);
    const refBaselines=refSamples.filter(sample=>sample.state==='baseline');
    // Original-vs-partitioned parity is a tighter gate than candidate quality.
    const parityThreshold={...thresholds,foregroundMAE:0.1,foregroundIoU:0.999};
    output.partitionParity=colorComparisons(originalSamples,refBaselines,controls,parityThreshold);
    output.partitionParityPass=output.partitionParity.every(record=>record.pass);
    const paritySheet=makeSheet(colorViews.map(view=>view.id));
    paritySheet.row(0,'Original source');paritySheet.row(1,'Partitioned source');
    for (const [index,view] of colorViews.entries()) {
      paritySheet.draw(0,index,originalSamples[index].rgba);
      paritySheet.draw(1,index,refBaselines[index].rgba);
    }
    output.contactSheets.push({profile:'<partition-parity>',view:'baseline',png:paritySheet.png()});
    if (!output.partitionParityPass || !output.rawRepeatPass) output.parityHold='Source/partitioned baseline or exact independent raw repeat failed';
    for (const profile of input.profiles) {
      const profileErrors=window.benchmarkErrors.length;
      const item={id:profile.id,...(profile.analyticCards ? {renderPath:'analytic-custom-shader',standardGLBEligible:false} : {}),
        ...(profile.batchedControls ? {renderPath:'batched-control-indices',stockRendererEligible:false} : {})}; output.profiles.push(item);
      let candidate;
      try {
        const baselineOnly=profile.uneditedOnly===true;
        candidate=await load(profile.file,baselineOnly ? [] : controls,profile.analyticCards===true);
        if (profile.batchedControls) {
          if (baselineOnly || profile.analyticCards) throw new Error('Batched controls require an editable profile without analytic cards');
          const started=performance.now();
          batchControls(candidate);
          candidate.stats.loadTiming.batchBuildMs=performance.now()-started;
          if (!candidate.batchChoose) throw new Error('Batched control renderer did not initialize');
        }
        if (options.measureTiming) firstUsableFrame(candidate,sourceFrame,options);
        item.rendered=textureEvidence(candidate);
        if (!baselineOnly) {
          const candidates=visibilityViews.map(view=>blockers(candidate,view,sourceFrame));
          item.masks=visibilityViews.map((view,index)=>encodeBlockers(view,candidates[index]));
          item.visibility=visibilityViews.map((view,index)=>({view:view.id,
            ...compareBlockers(refBlockers[index],candidates[index],controls,thresholds)}));
          item.visibilityPass=item.visibility.every(value=>value.pass);
        } else {
          item.editableUnsupported='This input has no independently editable control nodes';
          item.visibilityPass=false;
        }
        const selectedStates=baselineOnly ? [states[0]] : states;
        const selectedReference=baselineOnly ? refBaselines : refSamples;
        const candidateSamples=colorSamples(candidate,sourceFrame,closeFrame,selectedStates,colorViews);
        item.color=colorComparisons(selectedReference,candidateSamples,controls,thresholds);
        if (options.measureTiming && item.color.length) item.timing=await matchedRenderTiming(reference,candidate,sourceFrame,closeFrame,selectedStates.slice(0,2),options);
        if (profile.analyticCards) {
          const proof=candidate.stats.analyticCards;
          if (!(proof?.colorShaderCompiles>0 && proof.maskShaderCompiles>0 && proof.colorDrawCalls>0 && proof.maskDrawCalls>0)) throw new Error('Analytic card profile lacks real clip-shader mask/color draws');
          item.analyticCards={...proof,qualifiedFor:'custom research renderer only'};
        }
        item.colorPass=item.color.every(value=>value.pass);
        item.relativePass=item.visibilityPass && item.colorPass;
        item.pass=item.relativePass && output.partitionParityPass && output.rawRepeatPass;
        for (const view of colorViews) {
          const sheet=makeSheet(selectedStates.map(state=>state.id));
          sheet.row(0,'Partitioned source');sheet.row(1,profile.id);
          for (const [index,state] of selectedStates.entries()) {
            const ref=selectedReference.find(sample=>sample.view===view.id && sample.state===state.id);
            const cand=candidateSamples.find(sample=>sample.view===view.id && sample.state===state.id);
            sheet.draw(0,index,ref.rgba);sheet.draw(1,index,cand.rgba);
          }
          output.contactSheets.push({profile:profile.id,view:view.id,png:sheet.png()});
        }
        assertPageErrors(profileErrors);
      } catch(error) { item.pass=false;item.error=error.stack||String(error); }
      finally { candidate?.dispose(); }
    }
    // Adversarial geometric mutant: enlarge the highest-coverage control in
    // world space around its own center and shift it relative to the fixed
    // source camera. The altered model is the unchanged partitioned reference
    // for every other control. Rerender actual independent masks and color.
    const altered=reference.nodes.get(controls[first]);
    altered.updateWorldMatrix(true,true);
    const originalLocal=altered.matrix.clone();
    const oldAutoUpdate=altered.matrixAutoUpdate;
    const controlFrame=frame(altered);
    const scale=Math.max(2,sourceFrame.radius/controlFrame.radius*1.1);
    const center=controlFrame.center;
    const transform=new THREE.Matrix4().makeTranslation(center.x+sourceFrame.radius*0.32,center.y,center.z)
      .multiply(new THREE.Matrix4().makeScale(scale,scale,scale))
      .multiply(new THREE.Matrix4().makeTranslation(-center.x,-center.y,-center.z));
    const distortedWorld=transform.multiply(altered.matrixWorld);
    const parentInverse=altered.parent ? altered.parent.matrixWorld.clone().invert() : new THREE.Matrix4();
    altered.matrixAutoUpdate=false;
    altered.matrix.copy(parentInverse.multiply(distortedWorld));
    altered.matrixWorldNeedsUpdate=true;
    try {
      const visibility=visibilityViews.map((view,index)=>({view:view.id,
        ...compareBlockers(refBlockers[index],blockers(reference,view,sourceFrame),controls,thresholds)}));
      // A planted mutation can move the whole visible surface out of a macro
      // crop. Compare that empty result to the nonempty original and reject it.
      const color=colorComparisons(refSamples,colorSamples(reference,sourceFrame,closeFrame,states,colorViews,{allowEmptyBaseline:true}),controls,thresholds);
      output.plantedMutation={control:controls[first],scale,worldShiftX:sourceFrame.radius*0.32,visibility,color,
        detected:visibility.some(item=>!item.pass) && color.some(item=>!item.pass)};
    } finally {
      altered.matrix.copy(originalLocal);altered.matrixAutoUpdate=oldAutoUpdate;altered.matrixWorldNeedsUpdate=true;
    }
    // A second actual negative: disable the smallest covered control, selected
    // using only the reference masks in the current camera set. It can occupy
    // very few samples, so an object-wide normalized error might miss it. The
    // direct per-control IoU gate must reject its disappearance regardless.
    const smallest=rankControlCoverage(refBlockers,controls.length).filter(item=>item.pixels>0).at(-1);
    if (!smallest) throw new Error('No covered control available for disappearance test');
    const missingControl=controls[smallest.index];
    const missingViews=visibilityViews.map((view,index)=>{
      const changed=blockers(reference,view,sourceFrame,undefined,smallest.index);
      const comparison=compareBlockers(refBlockers[index],changed,controls,thresholds);
      return {view:view.id,control:comparison.controlStats.find(item=>item.id===missingControl),
        pass:comparison.pass,controlsPass:comparison.controlsPass,globalWorst:comparison.globalWorst};
    });
    const disappearanceDetected=missingViews.some(result=>result.control.referencePixels>0 && result.control.candidatePixels===0 &&
      result.control.iou===0 && !result.control.pass && !result.controlsPass && !result.pass);
    output.smallControlMutation={control:missingControl,referenceSamples:smallest.pixels,visibility:missingViews,detected:disappearanceDetected};
    output.plantedMutation.geometricDetected=output.plantedMutation.detected;
    output.plantedMutation.detected=output.plantedMutation.geometricDetected && disappearanceDetected;
    assertPageErrors(errorsBefore);
    output.pass=output.partitionParityPass && output.rawRepeatPass && output.plantedMutation.detected && output.profiles.some(profile=>profile.pass);
    return output;
  } catch(error) {output.error=error.stack||String(error);output.pass=false;return output;}
  finally {original?.dispose();reference?.dispose();}
};
window.benchmarkEnvironment={renderer:info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
  vendor:info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),webgl:gl.getParameter(gl.VERSION),three:THREE.REVISION,
  gpuTimerExtensionAvailable:Boolean(gpuTimer),
  method:'Static triangle samples, alpha-tested masks from decoded materials, binary single samples without antialiasing, fixed cameras and lights'};
window.disposeBenchmark=()=>{target?.dispose();draco.dispose();ktx2?.dispose();renderer.dispose();};
