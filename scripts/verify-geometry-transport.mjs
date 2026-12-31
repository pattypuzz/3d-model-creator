/** Read-only assembled GLB verification. Run from dependency-installed repository:
 * node PATH/verify-transport.mjs COMPILE_JSON CONFIRMATION_RECEIPT [--all]
 * Printed JSON contains receipt-bound actual-file comparisons. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
const require=createRequire(path.join(process.cwd(),'package.json'));
const load=async name=>import(pathToFileURL(require.resolve(name)).href);
const {NodeIO}=await load('@gltf-transform/core');
const {ALL_EXTENSIONS}=await load('@gltf-transform/extensions');
const {MeshoptDecoder}=await load('meshoptimizer');
const {MeshoptDecoder:PreviewDecoder}=await load('three/addons/libs/meshopt_decoder.module.js');
const sharp=require('sharp');
await Promise.all([MeshoptDecoder.ready,PreviewDecoder.ready]);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const check=(value,message)=>{if(!value)throw new Error(message);};
const equal=(a,b,message)=>check(isDeepStrictEqual(a,b),message);
const MESHOPT='EXT_meshopt_compression',WEBP='EXT_texture_webp';
const DRACO='KHR_draco_mesh_compression';
const arrayBytes=array=>Buffer.from(array.buffer,array.byteOffset,array.byteLength);
const copy=value=>structuredClone(value);
const readJSON=async file=>JSON.parse(await fs.readFile(file,'utf8'));
function glb(bytes){
  check(bytes.readUInt32LE(0)===0x46546c67&&bytes.readUInt32LE(4)===2&&bytes.readUInt32LE(8)===bytes.length,'Invalid GLB header');
  const end=20+bytes.readUInt32LE(12);
  check(bytes.readUInt32LE(16)===0x4e4f534a&&bytes.readUInt32LE(end+4)===0x004e4942&&end+8+bytes.readUInt32LE(end)===bytes.length,'Invalid GLB chunks');
  return {json:JSON.parse(bytes.toString('utf8',20,end)),bin:bytes.subarray(end+8)};
}
function viewBytes(asset,id){
  const v=asset.json.bufferViews[id];check(v,`Missing bufferView ${id}`);
  const e=v.extensions?.[MESHOPT];
  const slice=def=>{
    check(def.buffer===0,`External/nonphysical view ${id}`);
    const offset=def.byteOffset??0,end=offset+def.byteLength;
    check(Number.isSafeInteger(offset)&&offset>=0&&end<=asset.json.buffers[0].byteLength,`Invalid view ${id} range`);
    return asset.bin.subarray(offset,end);
  };
  if(!e)return slice(v);
  check(e.count*e.byteStride===v.byteLength,`Meshopt decoded size mismatch ${id}`);
  const decoded=Buffer.alloc(v.byteLength), preview=Buffer.alloc(v.byteLength), compressed=slice(e);
  MeshoptDecoder.decodeGltfBuffer(decoded,e.count,e.byteStride,compressed,e.mode,e.filter??'NONE');
  PreviewDecoder.decodeGltfBuffer(preview,e.count,e.byteStride,compressed,e.mode,e.filter??'NONE');
  check(decoded.equals(preview),`Runtime decoder byte mismatch ${id}`);
  return decoded;
}
async function decodedAccessors(bytes,asset){
  const dependencies={'meshopt.decoder':MeshoptDecoder};
  if((asset.json.meshes??[]).some(mesh=>mesh.primitives.some(p=>p.extensions?.[DRACO])))dependencies['draco3d.decoder']=await bundledDraco();
  const io=new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies(dependencies);
  const doc=await io.readBinary(bytes);
  const accessors=doc.getRoot().listAccessors();
  check(accessors.length===(asset.json.accessors??[]).length,'Accessor count differs after independent NodeIO parse');
  return accessors.map((accessor,i)=>{
    const array=accessor.getArray();check(array&&accessor.getCount()===asset.json.accessors[i].count,`Accessor ${i} missing/counted incorrectly`);
    return {array,bytes:arrayBytes(array),count:accessor.getCount(),width:accessor.getElementSize()*array.BYTES_PER_ELEMENT};
  });
}
let dracoPromise;
function bundledDraco(){
  dracoPromise??=(async()=>{
    // Three r160 ships its decoder as a standalone CommonJS-compatible
    // browser worker script inside an ESM package. Evaluate that trusted local
    // wrapper with CommonJS bindings and the matching bundled WASM binary.
    const wrapper=require.resolve('three/addons/libs/draco/gltf/draco_wasm_wrapper.js');
    const wasm=require.resolve('three/addons/libs/draco/gltf/draco_decoder.wasm');
    const module={exports:{}};
    const script=await fs.readFile(wrapper,'utf8');
    new Function('require','module','exports','__filename','__dirname',script)(require,module,module.exports,wrapper,path.dirname(wrapper));
    check(typeof module.exports==='function','Bundled Draco decoder wrapper missing');
    return module.exports({wasmBinary:await fs.readFile(wasm)});
  })();
  return dracoPromise;
}
function image(asset,id){
  const def=asset.json.images[id];check(def&&Number.isInteger(def.bufferView)&&!def.uri,`Image ${id} is not embedded`);
  return {def,bytes:viewBytes(asset,def.bufferView)};
}
async function rgba(bytes){
  const {data,info}=await sharp(bytes,{failOn:'error'}).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  check(info.channels===4&&data.length===info.width*info.height*4,'Non-RGBA decode');
  return {data,width:info.width,height:info.height};
}
async function images(a,b,profile){
  const changedViews=new Set(),results=[];
  equal((a.json.images??[]).length,(b.json.images??[]).length,'Image count changed');
  for(let i=0;i<(a.json.images??[]).length;i++){
    const x=image(a,i),y=image(b,i);
    if(x.bytes.equals(y.bytes)){
      equal(x.def,y.def,`Image ${i} metadata changed`);
      results.push({image:i,mime:x.def.mimeType,bytesExact:true,sha256:sha(x.bytes)});continue;
    }
    check(['webp-lossless','webp-quality'].includes(profile)&&y.def.mimeType==='image/webp',`Unexpected changed image ${i}`);
    equal({...x.def,mimeType:'image/webp'},y.def,`Image ${i} metadata changed beyond MIME`);
    const source=await rgba(x.bytes),candidate=await rgba(y.bytes);
    equal([source.width,source.height],[candidate.width,candidate.height],`Image ${i} dimensions changed`);
    let absolute=0,squared=0,max=0,changed=0,visibleAbsolute=0,visibleChannels=0;
    for(let offset=0;offset<source.data.length;offset+=4){
      check(source.data[offset+3]===candidate.data[offset+3],`Image ${i} alpha mismatch at pixel ${offset/4}`);
      let any=false;
      for(let c=0;c<3;c++){
        const delta=Math.abs(source.data[offset+c]-candidate.data[offset+c]);
        absolute+=delta;squared+=delta*delta;max=Math.max(max,delta);any||=delta!==0;
        if(source.data[offset+3]){visibleAbsolute+=delta;visibleChannels++;}
      }
      changed+=Number(any);
    }
    const exact=source.data.equals(candidate.data),channels=source.width*source.height*3;
    check(profile!=='webp-lossless'||exact,`Image ${i} lossless RGBA mismatch`);
    changedViews.add(x.def.bufferView);
    results.push({image:i,bytesExact:false,rgbaExact:exact,alphaExact:true,width:source.width,height:source.height,
      sourceSHA256:sha(x.bytes),candidateSHA256:sha(y.bytes),sourceRGBAHash:sha(source.data),candidateRGBAHash:sha(candidate.data),
      rgbMAE:absolute/channels,rgbRMSE:Math.sqrt(squared/channels),rgbMaxError:max,changedRGBPixels:changed,
      visibleRGBMAE:visibleChannels?visibleAbsolute/visibleChannels:0});
  }
  return {results,changedViews};
}
function tuples(primitive,accessors){
  check((primitive.mode??4)===4&&Number.isInteger(primitive.indices)&&!primitive.targets,'Cache proof requires indexed static triangles');
  const indices=accessors[primitive.indices].array;
  check(indices.length%3===0,'Malformed triangle indices');
  const attributes=Object.entries(primitive.attributes).sort(([a],[b])=>a.localeCompare(b));
  check(attributes.length>0,'Empty vertex tuple');
  const count=accessors[attributes[0][1]].count;
  const keys=Array.from({length:count},(_,index)=>{
    const tuple=attributes.map(([,id])=>{
      const a=accessors[id];check(a.count===count,'Mismatched primitive attribute counts');
      return a.bytes.toString('hex',index*a.width,(index+1)*a.width);
    });
    return tuple.join('/');
  });
  const triangles=[];
  for(let i=0;i<indices.length;i+=3){
    const values=[indices[i],indices[i+1],indices[i+2]];
    check(values.every(index=>Number.isInteger(index)&&index>=0&&index<count),'Triangle index out of range');
    triangles.push(values.map(index=>keys[index]).join('|'));
  }
  return triangles.sort();
}
function normalizeJSON(asset,cacheIds,webpIds){
  const j=copy(asset.json);
  for(const field of ['extensionsUsed','extensionsRequired']){
    if(j[field]){j[field]=j[field].filter(extension=>![MESHOPT,WEBP].includes(extension));if(!j[field].length)delete j[field];}
  }
  j.buffers=j.buffers.filter(buffer=>!buffer.extensions?.[MESHOPT]?.fallback);
  for(const buffer of j.buffers)delete buffer.byteLength;
  for(const v of j.bufferViews??[]){
    delete v.byteOffset;delete v.byteLength;delete v.buffer;
    if(v.extensions?.[MESHOPT]){delete v.extensions[MESHOPT];if(!Object.keys(v.extensions).length)delete v.extensions;}
  }
  for(const [i,a] of (j.accessors??[]).entries())if(cacheIds.has(i))for(const key of ['count','componentType','byteOffset','min','max'])delete a[key];
  for(const [i,img] of (j.images??[]).entries())if(webpIds.has(i))delete img.mimeType;
  for(const texture of j.textures??[]){
    if(texture.extensions?.[WEBP]&&webpIds.has(texture.extensions[WEBP].source)){
      check(texture.source===undefined,'Ambiguous texture fallback');
      texture.source=texture.extensions[WEBP].source;delete texture.extensions[WEBP];if(!Object.keys(texture.extensions).length)delete texture.extensions;
    }
  }
  return j;
}
async function verify(source,candidate,profile){
  const a=glb(source),b=glb(candidate);
  const imageResult=await images(a,b,profile);
  const webpIds=new Set(imageResult.results.filter(r=>!r.bytesExact).map(r=>r.image));
  const [aa,ba]=await Promise.all([decodedAccessors(source,a),decodedAccessors(candidate,b)]);
  equal(aa.length,ba.length,'Accessor count changed');
  const different=new Set();
  for(let i=0;i<aa.length;i++){
    if(!aa[i].bytes.equals(ba[i].bytes)||aa[i].array.constructor!==ba[i].array.constructor||!isDeepStrictEqual(a.json.accessors[i],b.json.accessors[i]))different.add(i);
  }
  check(!different.size||profile==='meshopt-cache','Full decoded accessor bytes or metadata changed outside cache profile');
  const cacheIds=new Set(),cacheViews=new Set(),triangles=[];
  for(const [mi,mesh] of (a.json.meshes??[]).entries())for(const [pi,p] of mesh.primitives.entries()){
    const ids=[p.indices,...Object.values(p.attributes)].filter(Number.isInteger);
    if(!ids.some(id=>different.has(id)))continue;
    const q=b.json.meshes[mi].primitives[pi];
    equal(p,q,`Cache primitive relationships changed ${mi}/${pi}`);
    const before=tuples(p,aa),after=tuples(q,ba);
    equal(before,after,`Oriented complete triangle tuples changed ${mi}/${pi}`);
    triangles.push({mesh:mi,primitive:pi,triangleCount:before.length,tupleSHA256:sha(Buffer.from(before.join('\n')))});
    for(const id of ids.filter(id=>different.has(id))){
      check(!cacheIds.has(id),`Changed cache accessor ${id} shared across primitives`);
      const attr=a.json.accessors[id],next=b.json.accessors[id];
      check(!attr.sparse&&!next.sparse&&!attr.extensions&&!next.extensions,'Unsupported cache accessor metadata');
      if(id!==p.indices)equal(attr.componentType,next.componentType,`Attribute component type changed ${id}`);
      for(const skin of a.json.skins??[])check(skin.inverseBindMatrices!==id,`Cache changed skin accessor ${id}`);
      for(const animation of a.json.animations??[])for(const sampler of animation.samplers??[])check(sampler.input!==id&&sampler.output!==id,`Cache changed animation accessor ${id}`);
      for(const m of a.json.meshes??[])for(const primitive of m.primitives)for(const target of primitive.targets??[])check(!Object.values(target).includes(id),`Cache changed morph accessor ${id}`);
      cacheIds.add(id);cacheViews.add(attr.bufferView);
    }
  }
  equal(cacheIds,different,'Changed accessor lacks complete triangle proof');
  equal(normalizeJSON(a,cacheIds,webpIds),normalizeJSON(b,cacheIds,webpIds),'Scene/material/node/animation/source metadata or references changed');
  equal(a.json.bufferViews.length,b.json.bufferViews.length,'View count changed');
  let exactViews=0;
  for(let i=0;i<a.json.bufferViews.length;i++){
    const x=viewBytes(a,i),y=viewBytes(b,i);
    if(x.equals(y)){exactViews++;continue;}
    check(cacheViews.has(i)||imageResult.changedViews.has(i),`Unexpected full decoded bufferView change ${i}`);
    if(cacheViews.has(i))check((a.json.accessors??[]).some((accessor,id)=>accessor.bufferView===i&&cacheIds.has(id)),`Missing cache view evidence ${i}`);
  }
  return {pass:true,profile,sourceSHA256:sha(source),candidateSHA256:sha(candidate),accessors:aa.length,accessorsExact:aa.length-different.size,
    decodedViews:a.json.bufferViews.length,exactViews,cacheTriangleProofs:triangles,metadataAndRelationshipsExact:true,
    images:imageResult.results};
}
async function checkedFile(file,expected){
  const bytes=await fs.readFile(file);
  check(bytes.length===expected.bytes&&sha(bytes)===expected.sha256,`Receipt-bound file mismatch ${file}`);
  return bytes;
}
const [compilePath,receiptPath,mode]=process.argv.slice(2);
check(compilePath&&receiptPath&&(!mode||mode==='--all'),'Usage: verify-transport.mjs COMPILE_JSON CONFIRMATION_RECEIPT [--all]');
const compileBytes=await fs.readFile(compilePath),compiled=JSON.parse(compileBytes),receipt=await readJSON(receiptPath);
check(receipt.compileSHA256===sha(compileBytes),'Confirmation receipt uses a different compile ledger');
const summary={method:'independent assembled GLB NodeIO accessor decode, both meshopt runtime decoders, raw JSON relationship checks and embedded image proof',models:[],pass:true};
for(const row of compiled.models){
  const decision=receipt.models.find(item=>item.id===row.id);check(decision,`Missing final receipt model ${row.id}`);
  const baseline=await checkedFile(row.baseline,row.baselineStats);
  const selected=row.profiles.find(p=>p.id===decision.profile);
  const accepted=decision.status==='confirmed-delivery'||decision.status==='retained-baseline';
  if(accepted){
    check(selected&&!selected.skipped&&selected.file===decision.file&&isDeepStrictEqual(selected.fileStats,decision.candidate),'Selected candidate receipt mismatch');
  }
  const fallbacks=row.profiles.filter(p=>p.id==='baseline'||(!p.skipped&&p.id==='meshopt-exact'));
  const profiles=mode==='--all'?row.profiles.filter(p=>!p.skipped&&(!(selected===p)||accepted)):[...new Map([...fallbacks,...(accepted?[selected]:[])].map(p=>[p.id,p])).values()];
  const result={id:row.id,selected:decision.profile??null,status:decision.status,reason:decision.reason??null,profiles:[]};summary.models.push(result);
  if(!accepted&&selected)result.heldCandidate={profile:selected.id,sha256:selected.fileStats?.sha256??null,verified:false,reason:decision.reason??'Final confirmation held candidate'};
  for(const profile of profiles){
    try{
      const bytes=await checkedFile(profile.file,profile.fileStats);
      if(profile.id==='baseline')check(bytes.equals(baseline),'Fallback baseline bytes differ');
      result.profiles.push(await verify(baseline,bytes,profile.id));
    }catch(error){result.profiles.push({profile:profile.id,pass:false,error:error.message});summary.pass=false;}
  }
}
console.log(JSON.stringify(summary,null,2));
if(!summary.pass)process.exitCode=1;
