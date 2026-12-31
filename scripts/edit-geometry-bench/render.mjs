import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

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
const renderer = new THREE.WebGLRenderer({antialias:false, preserveDrawingBuffer:true});
renderer.setPixelRatio(1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
document.body.appendChild(renderer.domElement);
const gl = renderer.getContext();
const info = gl.getExtension('WEBGL_debug_renderer_info');
const draco = new DRACOLoader().setDecoderPath('/three/examples/jsm/libs/draco/gltf/');
const camera = new THREE.PerspectiveCamera(42, 1, 0.001, 1000);
const scene = new THREE.Scene();
const fill = new THREE.HemisphereLight();
const key = new THREE.DirectionalLight();
scene.add(fill, key);
const background = new THREE.Color(0x27333a);
const black = new THREE.Color(0);
let resolution, target;

function light(view) {
  const preset = view.light === 1
    ? {sky:0xd7eaff, ground:0x9a8876, fill:1.6, sun:0xffe6cc, key:2.5, position:[-4,3,-2]}
    : {sky:0xe4ecff, ground:0xa5a191, fill:2.0, sun:0xfffaf0, key:2.7, position:[3,5,4]};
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
function aim(view, sourceFrame, closeFrame) {
  const focus = view.close ? closeFrame : sourceFrame;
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
function maskMaterial(material) {
  if (material.transparent || material.alphaHash) throw new Error('BLEND/alphaHash is unsupported for binary blocker masks');
  const mask = new THREE.MeshBasicMaterial({map:material.map || null, alphaMap:material.alphaMap || null,
    opacity:material.opacity, alphaTest:material.alphaTest, vertexColors:material.vertexColors,
    side:material.side, depthTest:false, depthWrite:false, blending:THREE.NoBlending, toneMapped:false, fog:false});
  // Reuse Three's real texture sampling, UV transforms, alpha factor, vertex
  // alpha and alpha test. After discard, output a single opaque white value.
  // No material RGB, lighting, occlusion or depth ordering may erase coverage.
  mask.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <alphatest_fragment>',
      '#include <alphatest_fragment>\n diffuseColor = vec4(1.0);');
  };
  mask.customProgramCacheKey = () => 'edit-blocker-binary-alpha-v1';
  return mask;
}
async function load(url, controls) {
  const errorsBefore = window.benchmarkErrors.length;
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco);
  const response = await fetch(url, {cache:'no-store'});
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  const parsed = await loader.parseAsync(await response.arrayBuffer(), new URL('.',url).href);
  const object = parsed.scene;
  const entries = [], maskMaterials = new Map(), textures = new Set(), geometries = new Set(), originals = new Set();
  const nodes = new Map();
  const controlIndex = new Map(controls.map((id,index) => [id,index]));
  const expectedTextures = new Set();
  let alphaMaskDrawables = 0, alphaMaskTexturedDrawables = 0, triangles = 0;
  // Everything here is a static scene sample: validate the actual Three
  // drawables and decoded texture dependencies before measuring anything.
  try {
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
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const masks = materials.map(material => {
        if (!material) throw new Error('Missing draw material');
        originals.add(material);
        const materialIndex = parsed.parser.associations.get(material)?.materials;
        const definition = parsed.parser.json.materials?.[materialIndex];
        if (definition?.alphaMode === 'BLEND' || material.transparent) throw new Error('GLTF BLEND is unsupported for exact binary blocker masks');
        if (material.transmission > 0) throw new Error('Optical transmission is unsupported for exact binary blocker masks');
        if (definition?.alphaMode === 'MASK' || material.alphaTest > 0) {
          alphaMaskDrawables++;
          if (material.map || material.alphaMap) alphaMaskTexturedDrawables++;
        }
        function inspect(value) {
          if (!value || typeof value !== 'object') return;
          for (const [name,child] of Object.entries(value)) {
            if (/Texture$/.test(name) && Number.isInteger(child?.index)) expectedTextures.add(child.index);
            else inspect(child);
          }
        }
        inspect(definition);
        for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
        if (!maskMaterials.has(material)) maskMaterials.set(material,maskMaterial(material));
        return maskMaterials.get(material);
      });
      if (!mesh.geometry?.attributes.position?.count) throw new Error('Empty mesh position attribute');
      geometries.add(mesh.geometry);
      triangles += (mesh.geometry.index?.count || mesh.geometry.attributes.position.count)/3;
      entries.push({mesh, control, layers:mesh.layers.mask, materials:mesh.material, mask:Array.isArray(mesh.material) ? masks : masks[0]});
    });
    if (!entries.length || !triangles) throw new Error('No triangle drawables');
    for (const [index,id] of controls.entries()) if (!entries.some(entry=>entry.control===index)) throw new Error(`Control ${id} has no triangle drawables`);
    for (const [index,texture] of Array.from(textures).entries()) {
      const image = texture.source?.data;
      if (!(image?.width > 0 && image?.height > 0)) throw new Error(`Material texture ${index} did not decode`);
    }
    for (const index of expectedTextures) {
      const texture = await parsed.parser.getDependency('texture',index);
      if (!(texture?.source?.data?.width > 0 && texture.source.data.height > 0)) throw new Error(`Declared material texture ${index} did not decode`);
    }
    if (expectedTextures.size && !textures.size) throw new Error('Declared textures missing from rendered materials');
    assertPageErrors(errorsBefore);
    return {object, entries, nodes, controls, stats:{meshDrawables:entries.length, triangles, decodedTextures:textures.size,
      expectedTextures:expectedTextures.size, alphaMaskDrawables, alphaMaskTexturedDrawables,
      decodedImageDimensions:[...new Set([...textures].map(texture=>`${texture.source.data.width}x${texture.source.data.height}`))],
      animationClips:parsed.animations.length}, dispose};
  } catch (error) { dispose(); throw error; }
  function dispose() {
    scene.remove(object);
    for (const entry of entries) { entry.mesh.material = entry.materials; entry.mesh.layers.mask=entry.layers; }
    for (const geometry of geometries) geometry.dispose();
    for (const texture of textures) texture.dispose();
    for (const material of originals) material.dispose();
    for (const material of maskMaterials.values()) material.dispose();
    renderer.renderLists.dispose();
  }
}
function activate(model) { scene.add(model.object); }
function deactivate(model) { scene.remove(model.object); }
function choose(model, predicate, masks) {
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
function blockers(model, view, sourceFrame, closeFrame) {
  aim(view,sourceFrame,closeFrame);
  activate(model);
  try {
    const codes = new Uint16Array(resolution * resolution);
    const partCoverage = [];
    for (let part=0; part<=model.controls.length; part++) {
      const {mask,foreground} = maskPixels(model,control => control === part);
      partCoverage.push(foreground);
      for (let i=0; i<codes.length; i++) if (mask[i]) codes[i] |= 1<<part;
    }
    // A real all-parts render is an independent check on the per-mask union.
    const combined = maskPixels(model,()=>true);
    for (let i=0; i<codes.length; i++) if (Boolean(codes[i]) !== Boolean(combined.mask[i])) throw new Error('Independent blocker OR did not reproduce rendered full coverage');
    if (!combined.foreground) throw new Error('No rendered model coverage');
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
    rows.push({hide,visibleXor,revealedXor,revealedIoU:revealedUnion ? hist[5][hide]/revealedUnion : null,
      disagreement:occupied ? Math.max(visibleXor,revealedXor)/occupied : 0,
      referenceVisible:hist[0][hide],candidateVisible:hist[1][hide],referenceRevealed:hist[3][hide],candidateRevealed:hist[4][hide]});
  }
  const worst = rows.reduce((best,row)=>row.disagreement>best.disagreement ? row : best,rows[0]);
  return {occupied,worst,rows};
}
function compareBlockers(ref,candidate,controls,thresholds) {
  const n=controls.length;
  const global=compareRegion(ref.codes,candidate.codes,n,0,0,resolution,resolution);
  const tiles=[];
  const tileSize=Math.max(16, Math.ceil(resolution/8));
  let testedTiles=0, sparseTiles=0;
  for (let y=0;y<resolution;y+=tileSize) for (let x=0;x<resolution;x+=tileSize) {
    const tile=compareRegion(ref.codes,candidate.codes,n,x,y,Math.min(x+tileSize,resolution),Math.min(y+tileSize,resolution));
    if (tile.occupied < thresholds.minTilePixels) { if (tile.occupied) sparseTiles++; continue; }
    testedTiles++;
    tiles.push({x,y:resolution-Math.min(y+tileSize,resolution),occupied:tile.occupied,...tile.worst});
  }
  tiles.sort((a,b)=>b.disagreement-a.disagreement);
  if (!testedTiles) throw new Error('No sufficiently occupied visibility tiles for local gate');
  const controlStats=controls.concat(['<permanent>']).map((id,index)=>{
    const bit=1<<index;
    let referencePixels=0,candidatePixels=0,intersection=0,union=0;
    for (let i=0;i<ref.codes.length;i++) {
      const a=Boolean(ref.codes[i]&bit), b=Boolean(candidate.codes[i]&bit);
      referencePixels+=Number(a); candidatePixels+=Number(b); intersection+=Number(a&&b); union+=Number(a||b);
    }
    return {id,referencePixels,candidatePixels,intersection,union,disagreementPixels:union-intersection,iou:union ? intersection/union : null};
  }).sort((a,b)=>b.disagreementPixels-a.disagreementPixels);
  const hidden = row=>controls.filter((_,index)=>row.hide&(1<<index));
  const decorate = row=>({...row,hiddenControls:hidden(row)});
  return {globalOccupied:global.occupied,globalWorst:decorate(global.worst),localWorst:decorate(tiles[0]),
    globalHideSubsets:global.rows.map(decorate), testedTiles,sparseTiles,minTilePixels:thresholds.minTilePixels,tileSize,
    worstTiles:tiles.slice(0,8).map(decorate),controlStats,
    pass:global.worst.disagreement<=thresholds.globalDisagreement && tiles[0].disagreement<=thresholds.localDisagreement};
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
function compareColor(a,b,thresholds) {
  let union=0, intersection=0, absolute=0, changed=0;
  for (let i=0;i<a.mask.length;i++) {
    if (!(a.mask[i] || b.mask[i])) continue;
    union++;
    intersection+=Number(Boolean(a.mask[i] && b.mask[i]));
    let changedHere=false;
    for (let c=0;c<3;c++) {
      const diff=Math.abs(a.rgba[i*4+c]-b.rgba[i*4+c]);
      absolute+=diff; changedHere ||= diff>0;
    }
    changed+=Number(changedHere);
  }
  const mae=union ? absolute/(union*3) : 0, iou=union ? intersection/union : 1;
  return {referenceForeground:a.foreground,candidateForeground:b.foreground,foregroundUnion:union,foregroundIntersection:intersection,
    changedForegroundPixels:changed,noForegroundEvidence:union===0,foregroundMeanAbsoluteChannelError:mae,foregroundMAE01:mae/255,foregroundIoU:iou,
    drawCalls:b.calls,triangles:b.triangles,pass:mae<=thresholds.foregroundMAE && iou>=thresholds.foregroundIoU};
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
function colorSamples(model,sourceFrame,closeFrame,states,views) {
  const samples=[];
  activate(model);
  try {
    for (const view of views) {
      aim(view,sourceFrame,closeFrame);
      for (const state of states) {
        const pixels=renderColor(model,state.hidden);
        if (!state.hidden.length && !pixels.foreground) throw new Error(`No baseline foreground for ${view.id}`);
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
  const visibilityViews=options.viewSet==='training' ? VISIBILITY_VIEWS : options.viewSet==='heldout' ? HELDOUT_VISIBILITY_VIEWS : [...VISIBILITY_VIEWS,...HELDOUT_VISIBILITY_VIEWS];
  const colorViews=options.viewSet==='training' ? TRAINING_COLOR_VIEWS : options.viewSet==='heldout' ? HELDOUT_COLOR_VIEWS : [...TRAINING_COLOR_VIEWS,...HELDOUT_COLOR_VIEWS];
  const output={id:input.id,controls,visibilityViews,colorViews,thresholds,profiles:[],contactSheets:[]};
  let original, reference;
  try {
    original=await load(input.original,[]);
    const sourceFrame=frame(original.object);
    reference=await load(input.reference,controls);
    output.sourceFrame=frameData(sourceFrame);
    output.original=textureEvidence(original); output.reference=textureEvidence(reference);
    const refBlockers=visibilityViews.map(view=>blockers(reference,view,sourceFrame));
    output.referenceMasks=visibilityViews.map((view,index)=>encodeBlockers(view,refBlockers[index]));
    const trainingBlockers=options.viewSet==='heldout' ? VISIBILITY_VIEWS.map(view=>blockers(reference,view,sourceFrame)) : refBlockers.slice(0,VISIBILITY_VIEWS.length);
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
    const states=[{id:'baseline',hidden:[]},{id:'hide-first',hidden:[first]}];
    if (second!==undefined) states.push({id:'hide-second',hidden:[first,second]},{id:'reveal-first',hidden:[second]});
    else states.push({id:'reveal-first',hidden:[]});
    output.multipleControlsTested=second!==undefined;
    output.editSequence=states.map(state=>({id:state.id,hiddenControls:state.hidden.map(i=>controls[i])}));
    const originalSamples=colorSamples(original,sourceFrame,closeFrame,[states[0]],colorViews);
    const refSamples=colorSamples(reference,sourceFrame,closeFrame,states,colorViews);
    const refBaselines=refSamples.filter(sample=>sample.state==='baseline');
    // Original-vs-partitioned parity is a tighter gate than candidate quality.
    const parityThreshold={foregroundMAE:0.1,foregroundIoU:0.999};
    output.partitionParity=colorComparisons(originalSamples,refBaselines,controls,parityThreshold);
    output.partitionParityPass=output.partitionParity.every(record=>record.pass);
    const paritySheet=makeSheet(colorViews.map(view=>view.id));
    paritySheet.row(0,'Original source');paritySheet.row(1,'Partitioned source');
    for (const [index,view] of colorViews.entries()) {
      paritySheet.draw(0,index,originalSamples[index].rgba);
      paritySheet.draw(1,index,refBaselines[index].rgba);
    }
    output.contactSheets.push({profile:'<partition-parity>',view:'baseline',png:paritySheet.png()});
    if (!output.partitionParityPass) throw new Error('Partitioned source failed visual parity with original');
    original.dispose(); original=null;
    for (const profile of input.profiles) {
      const profileErrors=window.benchmarkErrors.length;
      const item={id:profile.id}; output.profiles.push(item);
      let candidate;
      try {
        const baselineOnly=profile.uneditedOnly===true;
        candidate=await load(profile.file,baselineOnly ? [] : controls);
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
        item.colorPass=item.color.every(value=>value.pass);
        item.pass=item.visibilityPass && item.colorPass;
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
      const color=colorComparisons(refSamples,colorSamples(reference,sourceFrame,closeFrame,states,colorViews),controls,thresholds);
      output.plantedMutation={control:controls[first],scale,worldShiftX:sourceFrame.radius*0.32,visibility,color,
        detected:visibility.some(item=>!item.pass) && color.some(item=>!item.pass)};
    } finally {
      altered.matrix.copy(originalLocal);altered.matrixAutoUpdate=oldAutoUpdate;altered.matrixWorldNeedsUpdate=true;
    }
    assertPageErrors(errorsBefore);
    output.pass=output.partitionParityPass && output.plantedMutation.detected && output.profiles.some(profile=>profile.pass);
    return output;
  } catch(error) {output.error=error.stack||String(error);output.pass=false;return output;}
  finally {original?.dispose();reference?.dispose();}
};
window.benchmarkEnvironment={renderer:info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
  vendor:info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),webgl:gl.getParameter(gl.VERSION),three:THREE.REVISION,
  method:'Static triangle samples, alpha-tested masks from decoded materials, binary single samples without antialiasing, fixed cameras and lights'};
