/** Optional isolated Khronos encoder-backed GPU texture transport derivative. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRTextureBasisu } from '@gltf-transform/extensions';
import { listTextureSlots } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import { pngColorSafe } from './geometryDelivery.mjs';
const run = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const COLOR = new Set(['baseColorTexture','emissiveTexture']);
const DATA = new Set(['normalTexture','occlusionTexture','metallicRoughnessTexture']);

export function ktxTextureRole(slots, alphaMode, profile) {
  if (!slots.length || slots.some(slot=>!COLOR.has(slot)&&!DATA.has(slot))) return null;
  if (slots.every(slot=>COLOR.has(slot))) {
    if (alphaMode==='BLEND' || (alphaMode!=='OPAQUE' && profile!=='ktx-mask-uastc')) return null;
    return 'srgb';
  }
  if (profile!=='ktx-color-uastc' && slots.every(slot=>DATA.has(slot))) return 'linear';
  return null; // mixed transfer functions or unsupported extension roles remain exact
}

export async function ktxImageColorSafe(image,mime,role) {
  if (mime==='image/png') return pngColorSafe(Buffer.from(image),{allowSRGB:role==='srgb'});
  if (mime!=='image/jpeg') return false;
  const metadata=await sharp(image,{failOn:'error'}).metadata();
  return metadata.space==='srgb' && metadata.channels===3 && metadata.depth==='uchar' &&
    !metadata.icc && !metadata.exif && !metadata.xmp && !metadata.iptc && !metadata.orientation;
}

export async function compileKtxDelivery(inputBytes,{encoderPath,profile='ktx-all-uastc',threads=4}={}) {
  if (!['ktx-color-uastc','ktx-all-uastc','ktx-mask-uastc'].includes(profile)) throw new Error('Invalid KTX delivery profile');
  if (!encoderPath || !path.isAbsolute(encoderPath) || !Number.isInteger(threads) || threads<1 || threads>8) throw new Error('Explicit verified encoder and bounded threads required');
  const source=Buffer.from(inputBytes);
  const io=new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({'meshopt.decoder':MeshoptDecoder,'meshopt.encoder':MeshoptEncoder});
  await Promise.all([MeshoptDecoder.ready,MeshoptEncoder.ready]);
  const json=await io.binaryToJSON(source);
  const supported=new Set(ALL_EXTENSIONS.map(e=>e.EXTENSION_NAME));
  if ((json.json.extensionsUsed??[]).some(e=>!supported.has(e))) throw new Error('Unsupported source extension in KTX derivative');
  const doc=await io.readJSON(json);
  const root=doc.getRoot();
  if (doc.hasExtension('KHR_texture_basisu')) throw new Error('Already Basis-compressed source');
  const receipt={profile,sourceSHA256:digest(source),sourceBytes:source.length,requiresVisualGate:true,
    requiredExtension:'KHR_texture_basisu',encoderPath,encoderVersion:null,textures:[],scope:'GPU texture transport only; exact source retained separately; sampled rendering/device compatibility requires evidence'};
  const env={...process.env};delete env.TOKTX_OPTIONS;
  receipt.encoderVersion=(await run(encoderPath,['--version'],{env,timeout:20000})).stdout.trim();
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'morphiv-ktx-'));
  try {
    for(const [index,texture] of root.listTextures().entries()) {
      const image=texture.getImage(),mime=texture.getMimeType(),size=texture.getSize(),slots=listTextureSlots(texture);
      const alphaModes=root.listMaterials().filter(m=>m.getBaseColorTexture()===texture).map(m=>m.getAlphaMode());
      const alphaMode=alphaModes.includes('BLEND')?'BLEND':alphaModes.includes('MASK')?'MASK':'OPAQUE';
      const role=root.listMaterials().some(m=>m.getAlphaMode()==='BLEND')?null:ktxTextureRole(slots,alphaMode,profile);
      const row={index,name:texture.getName(),slots,mime,dimensions:size,sourceSHA256:image?digest(image):null,sourceBytes:image?.byteLength??0,converted:false};
      receipt.textures.push(row);
      if (!role || !image || !size || size.some(x=>!Number.isInteger(x)||x<4||x%4!==0) || !['image/png','image/jpeg'].includes(mime)) {row.reason='Unsupported role, dimensions, alpha policy, or image type';continue;}
      if (!await ktxImageColorSafe(image,mime,role)) {row.reason='Image color metadata or precision is not certified';continue;}
      const input=path.join(temp,`input-${index}.${mime==='image/png'?'png':'jpg'}`), output=path.join(temp,`output-${index}.ktx2`);
      await fs.writeFile(input,image);
      const args=['--t2','--encode','uastc','--uastc_quality','3','--zcmp','10','--genmipmap','--assign_oetf',role,
        '--assign_primaries',role==='srgb'?'bt709':'none','--threads',String(threads),'--',output,input];
      try { await run(encoderPath,args,{env,timeout:180000,maxBuffer:1000000}); } catch(error) {row.reason='Encoder failed: '+String(error.stderr||error.message).slice(0,300);continue;}
      const payload=await fs.readFile(output);
      // KTX2 identifier, declared dimensions and complete mip chain. Source roles are unchanged.
      if (payload.length<80 || payload.subarray(0,12).toString('hex')!=='ab4b5458203230bb0d0a1a0a' || payload.readUInt32LE(20)!==size[0] || payload.readUInt32LE(24)!==size[1]) throw new Error('Encoded KTX2 header mismatch');
      const dfd=payload.readUInt32LE(48), expectedLevels=1+Math.floor(Math.log2(Math.max(...size)));
      if (payload.readUInt32LE(12)!==0 || payload.readUInt32LE(40)!==expectedLevels || payload.readUInt32LE(44)!==2 || dfd+15>=payload.length || payload[dfd+12]!==166 || payload[dfd+13]!== (role==='srgb'?1:0) || payload[dfd+14]!== (role==='srgb'?2:1)) throw new Error('Unexpected Basis UASTC DFD/levels/transfer');
      row.candidateSHA256=digest(payload);row.candidateBytes=payload.length;row.levels=payload.readUInt32LE(40);row.transfer=role;
      // Only change a texture where the actual compressed file is smaller. Keep original byte fallback in the exact source.
      if (payload.length>=image.byteLength) {row.reason='Encoded payload not smaller';continue;}
      texture.setImage(payload).setMimeType('image/ktx2');row.converted=true;
    }
    if (!receipt.textures.some(t=>t.converted)) return {bytes:source,receipt:{...receipt,accepted:false,candidateBytes:source.length,candidateSHA256:digest(source),reason:'No smaller eligible KTX2 image'}};
    doc.createExtension(KHRTextureBasisu).setRequired(true);
    const candidate=Buffer.from(await io.writeBinary(doc));
    if (candidate.length>=source.length) return {bytes:source,receipt:{...receipt,accepted:false,candidateBytes:source.length,candidateSHA256:digest(source),reason:'Encoded GLB not smaller'}};
    return {bytes:candidate,receipt:{...receipt,accepted:true,candidateBytes:candidate.length,candidateSHA256:digest(candidate)}};
  } finally {
    // Only this invocation's immediately-created temporary work directory is removed.
    await fs.rm(temp,{recursive:true,force:true});
  }
}
