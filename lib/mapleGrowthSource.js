/** Validate the calibrated maple atlas after a direct, append-only PBR edit. */
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const { inflateSync } = require('node:zlib');
const { parseGlb } = require('./plantEnhancement');

const MAPLE_SOURCE_SHA256 = 'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const SIZE = 1024;
const ROW = SIZE * 4;
const PNG_HEADER = Buffer.from([137,80,78,71,13,10,26,10]);

const crcTable=Array.from({length:256},(_,value)=>{
  for(let bit=0;bit<8;bit++)value=value&1?0xedb88320^(value>>>1):value>>>1;
  return value>>>0;
});
function crc32(data) {
  let crc=0xffffffff;
  for(const byte of data)crc=crcTable[(crc^byte)&255]^(crc>>>8);
  return (crc^0xffffffff)>>>0;
}

function paeth(a,b,c) {
  const p=a+b-c, da=Math.abs(p-a), db=Math.abs(p-b), dc=Math.abs(p-c);
  return da<=db && da<=dc ? a : db<=dc ? b : c;
}

// Both calibrated atlas variants are noninterlaced 1024-square RGBA8 PNGs.
// Reject other encodings and compare the decoded alpha plane, not RGB or PNG bytes.
function atlasAlpha(png) {
  if (!png.subarray(0,8).equals(PNG_HEADER)) throw new Error('Invalid maple atlas PNG.');
  const chunks=[];
  let ended=false;
  for (let i=8; i+12<=png.length;) {
    const length=png.readUInt32BE(i), kind=png.toString('ascii',i+4,i+8), next=i+length+12;
    if(next>png.length) throw new Error('Invalid maple atlas PNG chunk.');
    const data=png.subarray(i+8,next-4);
    if(crc32(png.subarray(i+4,next-4))!==png.readUInt32BE(next-4))throw new Error('Invalid maple atlas PNG checksum.');
    if(i===8) {
      if(kind!=='IHDR'||length!==13||data.readUInt32BE(0)!==SIZE||data.readUInt32BE(4)!==SIZE||
         !data.subarray(8).equals(Buffer.from([8,6,0,0,0]))) throw new Error('Unsupported maple atlas encoding.');
    } else if(kind==='IDAT') chunks.push(data);
    else if(kind==='IEND'&&length===0&&next===png.length) {ended=true;break;}
    else if(!['gAMA','pHYs','iCCP','cHRM','sRGB'].includes(kind)) throw new Error('Unsupported maple atlas PNG chunk.');
    i=next;
  }
  if(!ended||!chunks.length)throw new Error('Incomplete maple atlas PNG.');
  const raw=inflateSync(Buffer.concat(chunks),{maxOutputLength:(ROW+1)*SIZE});
  if(raw.length!==(ROW+1)*SIZE)throw new Error('Invalid maple atlas pixels.');
  const alpha=Buffer.alloc(SIZE*SIZE);
  let previous=Buffer.alloc(ROW);
  for(let y=0;y<SIZE;y++) {
    const start=y*(ROW+1), filter=raw[start], row=raw.subarray(start+1,start+ROW+1);
    if(filter>4)throw new Error('Unsupported maple atlas scanline filter.');
    // PNG predictors operate on the same channel of the neighboring pixel.
    for(let x=3;x<ROW;x+=4) {
      const a=x>=4?row[x-4]:0, b=previous[x], c=x>=4?previous[x-4]:0;
      const predictor=filter===0?0:filter===1?a:filter===2?b:filter===3?Math.floor((a+b)/2):paeth(a,b,c);
      row[x]=(row[x]+predictor)&255;
      alpha[y*SIZE+(x>>2)]=row[x];
    }
    previous=row;
  }
  return alpha;
}

function atlas(json, bin) {
  const slot=json.materials[0].pbrMetallicRoughness.baseColorTexture;
  const texture=json.textures[slot.index], image=json.images[texture.source], view=json.bufferViews[image.bufferView];
  const start=view.byteOffset??0, length=view.byteLength;
  if(!equal(Object.keys(texture).sort(),['sampler','source'])||texture.sampler!==0||image.mimeType!=='image/png'||
     view.buffer!==0||['extensions','byteStride','target'].some(key=>Object.hasOwn(view,key))||!Number.isSafeInteger(start)||start<0||
     !Number.isSafeInteger(length)||length<=0||start+length>json.buffers[0].byteLength||start+length>bin.length)throw new Error('Invalid maple atlas binding.');
  return bin.subarray(start,start+length);
}

function binary(parsed) {
  const {remaining}=parsed;
  if(remaining.length!==remaining.readUInt32LE(0)+8)throw new Error('Expected single maple binary chunk.');
  return remaining.subarray(8);
}

function verifiesMaplePbrSource(bytes, original) {
  if(!Buffer.isBuffer(original)||hash(original)!==MAPLE_SOURCE_SHA256)return false;
  try {
    const before=parseGlb(original), after=parseGlb(bytes), beforeBin=binary(before), afterBin=binary(after);
    if(afterBin.length<=beforeBin.length||!afterBin.subarray(0,beforeBin.length).equals(beforeBin))return false;
    const source=before.json, candidate=after.json;
    const normalized=structuredClone(candidate);
    for(const name of ['bufferViews','images','textures']) {
      if(!Array.isArray(candidate[name])||!equal(candidate[name].slice(0,source[name].length),source[name]))return false;
      normalized[name]=source[name];
    }
    normalized.buffers[0].byteLength=source.buffers[0].byteLength;
    const material=normalized.materials[0], pbr=material.pbrMetallicRoughness, sourcePbr=source.materials[0].pbrMetallicRoughness;
    if(!material.normalTexture&&!material.occlusionTexture&&!pbr.metallicRoughnessTexture&&
       pbr.baseColorTexture.index===sourcePbr.baseColorTexture.index)return false;
    delete material.normalTexture;
    delete material.occlusionTexture;
    if(pbr.metallicRoughnessTexture) {
      if(pbr.roughnessFactor!==1||![0,1].includes(pbr.metallicFactor))return false;
      delete pbr.metallicRoughnessTexture;
      delete pbr.roughnessFactor;
      pbr.metallicFactor=sourcePbr.metallicFactor;
    }
    pbr.baseColorTexture.index=sourcePbr.baseColorTexture.index;
    if(!equal(normalized,source))return false;
    const sourceAtlas=atlas(source,beforeBin), candidateAtlas=atlas(candidate,afterBin);
    return sourceAtlas.equals(candidateAtlas)||atlasAlpha(sourceAtlas).equals(atlasAlpha(candidateAtlas));
  } catch {return false;}
}

const hasDirectMaplePbrParent = (manifest,version) => !!version &&
  ['pbr-maps','pbr-map-attachment'].includes(version.recipe) &&
  version.parentVersionId===manifest.originalVersionId && version.parentSha256===MAPLE_SOURCE_SHA256 &&
  version.versionId===manifest.acceptedVersionId;

async function maplePbrOriginal(workspace, manifest, version, bytes) {
  if(!hasDirectMaplePbrParent(manifest,version))return null;
  const original=await workspace.readVersion(manifest.assetId,manifest.originalVersionId);
  if(original.version.sha256!==MAPLE_SOURCE_SHA256||!verifiesMaplePbrSource(bytes,original.bytes))return null;
  return original.bytes;
}

module.exports={ MAPLE_SOURCE_SHA256, verifiesMaplePbrSource, hasDirectMaplePbrParent, maplePbrOriginal };
