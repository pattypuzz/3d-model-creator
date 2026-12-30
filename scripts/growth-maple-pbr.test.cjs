const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { deflateSync, crc32 } = require('node:zlib');
const { parseGlb } = require('../lib/plantEnhancement');
const { MAPLE_SOURCE_SHA256, verifiesMaplePbrSource, hasDirectMaplePbrParent, maplePbrOriginal } = require('../lib/mapleGrowthSource');
const { componentProfileForHash } = require('../lib/plantGrowth');

const hash = bytes=>createHash('sha256').update(bytes).digest('hex');
const originalVersion={versionId:'original',sha256:MAPLE_SOURCE_SHA256};
const candidateVersion={versionId:'candidate',parentVersionId:'original',parentSha256:MAPLE_SOURCE_SHA256,recipe:'pbr-maps'};
const manifest={assetId:'maple',originalVersionId:'original',acceptedVersionId:'candidate'};

test('only direct accepted PBR descendants of the calibrated original are eligible for verification',()=>{
  assert.equal(componentProfileForHash(MAPLE_SOURCE_SHA256),'japanese-laceleaf-maple');
  assert.equal(componentProfileForHash('0'.repeat(64)),null);
  assert.ok(hasDirectMaplePbrParent(manifest,candidateVersion));
  assert.ok(hasDirectMaplePbrParent(manifest,{...candidateVersion,recipe:'pbr-map-attachment'}));
  for(const version of [{...candidateVersion,recipe:'geometry'},{...candidateVersion,parentVersionId:'another'},
    {...candidateVersion,parentSha256:'0'.repeat(64)},{...candidateVersion,versionId:'unaccepted'}]) {
    assert.equal(hasDirectMaplePbrParent(manifest,version),false);
  }
  assert.equal(verifiesMaplePbrSource(Buffer.alloc(12),Buffer.alloc(12)),false);
});

function encode(json,bin) {
  const raw=Buffer.from(JSON.stringify(json));
  const padded=Buffer.concat([raw,Buffer.alloc((4-raw.length%4)%4,32)]);
  const header=Buffer.alloc(20), tail=Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67); header.writeUInt32LE(2,4);
  header.writeUInt32LE(28+padded.length+bin.length,8); header.writeUInt32LE(padded.length,12);
  header.writeUInt32LE(0x4e4f534a,16); tail.writeUInt32LE(bin.length); tail.writeUInt32LE(0x004e4942,4);
  return Buffer.concat([header,padded,tail,bin]);
}

function opaqueAtlas() {
  function chunk(type,body) {
    const tag=Buffer.from(type), length=Buffer.alloc(4), crc=Buffer.alloc(4);
    length.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(Buffer.concat([tag,body])));
    return Buffer.concat([length,tag,body,crc]);
  }
  const header=Buffer.alloc(13); header.writeUInt32BE(1024); header.writeUInt32BE(1024,4); header[8]=8; header[9]=6;
  const rows=Buffer.alloc(1024*4097,255);
  for(let y=0;y<1024;y++)rows[y*4097]=0;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
}

const fixture=process.env.MAPLE_PBR_FIXTURE_DIR;
test('actual maple V3 and valid original atlas variant pass both validators; geometry, UV and alpha drift fail', {skip:!fixture}, async()=>{
  const original=await fs.readFile(path.join(fixture,'original.glb'));
  const candidate=await fs.readFile(path.join(fixture,'accepted.glb'));
  assert.equal(hash(original),MAPLE_SOURCE_SHA256);
  const fresh=()=>{const {json,remaining}=parseGlb(candidate);return {json,bin:Buffer.from(remaining.subarray(8))};};
  const variants=[['candidate',candidate,true]];
  let {json,bin}=fresh();
  json.materials[0].pbrMetallicRoughness.baseColorTexture.index=0;
  variants.push(['original-atlas',encode(json,bin),true]);
  ({json,bin}=fresh()); bin[0]^=1;
  variants.push(['geometry',encode(json,bin),false]);
  ({json,bin}=fresh()); json.materials[0].pbrMetallicRoughness.baseColorTexture.texCoord=1;
  variants.push(['uv-binding',encode(json,bin),false]);
  ({json,bin}=fresh()); json.nodes[0].rotation=[0,0,0,1];
  variants.push(['root-transform',encode(json,bin),false]);
  ({json,bin}=fresh()); json.materials[0].alphaCutoff=.3;
  variants.push(['alpha-cutoff',encode(json,bin),false]);
  ({json,bin}=fresh());
  const opaque=opaqueAtlas(), padded=Buffer.concat([opaque,Buffer.alloc((4-opaque.length%4)%4)]);
  const image=json.images[json.textures[json.materials[0].pbrMetallicRoughness.baseColorTexture.index].source];
  json.bufferViews[image.bufferView]={buffer:0,byteOffset:bin.length,byteLength:opaque.length};
  bin=Buffer.concat([bin,padded]); json.buffers[0].byteLength=bin.length;
  variants.push(['alpha-pixels',encode(json,bin),false]);
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'maple-growth-profile-'));
  try {
    const originalPath=path.join(directory,'original.glb'); await fs.writeFile(originalPath,original);
    const worker=path.join(__dirname,'../lib/plant-worker');
    for(const [name,bytes,expected] of variants) {
      assert.equal(verifiesMaplePbrSource(bytes,original),expected,name);
      const file=path.join(directory,name+'.glb'); await fs.writeFile(file,bytes);
      const result=spawnSync('python3',['-B','-c',`import sys;sys.path.insert(0,sys.argv[1]);from maple_growth_source import verifies_maple_pbr_source;print(verifies_maple_pbr_source(sys.argv[2],sys.argv[3]))`,worker,file,originalPath],{encoding:'utf8'});
      assert.equal(result.status,0,result.stderr);
      assert.equal(result.stdout.trim(),expected?'True':'False',name);
    }
    const workspace={readVersion:async()=>({version:originalVersion,bytes:original})};
    assert.deepEqual(await maplePbrOriginal(workspace,manifest,candidateVersion,candidate),original);
    assert.equal(await maplePbrOriginal(workspace,manifest,{...candidateVersion,recipe:'geometry'},candidate),null);
  } finally { await fs.rm(directory,{recursive:true,force:true}); }
});
