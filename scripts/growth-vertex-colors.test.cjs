const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSource, vertexColorsAreNeutral, assertVertexColorPreservation, assertArVertexColorCompatibility } = require('../lib/plantGrowth');

function fixture() {
  const json = {
    asset:{version:'2.0'},
    scene:0,
    scenes:[{nodes:[0]}],
    nodes:[{mesh:0}],
    meshes:[{primitives:[{attributes:{POSITION:0,NORMAL:1,COLOR_0:2,COLOR_1:3}}]}],
    buffers:[{byteLength:132}],
    bufferViews:[
      {buffer:0,byteOffset:0,byteLength:36},
      {buffer:0,byteOffset:36,byteLength:36},
      {buffer:0,byteOffset:72,byteLength:12},
      {buffer:0,byteOffset:84,byteLength:36},
    ],
    accessors:[
      {bufferView:0,componentType:5126,type:'VEC3',count:3,min:[0,0,0],max:[1,1,1]},
      {bufferView:1,componentType:5126,type:'VEC3',count:3},
      {bufferView:2,componentType:5121,type:'VEC4',count:3,normalized:true},
      {bufferView:3,componentType:5126,type:'VEC3',count:3},
    ],
  };
  const payload = Buffer.alloc(132,0);
  Buffer.from([10,20,30,40,50,60,70,80,90,100,110,120]).copy(payload,72);
  for (let i=0;i<9;i++) payload.writeFloatLE(i/10,84+i*4);
  return {json,payload};
}
function encode(json,payload) {
  const text = Buffer.from(JSON.stringify(json));
  const padding = Buffer.alloc((4-text.length%4)%4,32);
  const header = Buffer.alloc(20);
  const bin = Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67,0);
  header.writeUInt32LE(2,4);
  header.writeUInt32LE(header.length+text.length+padding.length+bin.length+payload.length,8);
  header.writeUInt32LE(text.length+padding.length,12);
  header.writeUInt32LE(0x4e4f534a,16);
  bin.writeUInt32LE(payload.length,0);
  bin.writeUInt32LE(0x004e4942,4);
  return Buffer.concat([header,text,padding,bin,payload]);
}

test('growth permits both authored colors and proves non-geometric payload and topology are unchanged',()=>{
  const {json,payload} = fixture();
  const before = encode(json,payload);
  validateSource(before);
  payload.writeFloatLE(2,12);
  payload.writeFloatLE(1,40);
  json.accessors[0].max = [2,1,1];
  const after = encode(json,payload);
  validateSource(after);
  assert.doesNotThrow(()=>assertVertexColorPreservation(before,after));
  payload[72] ^= 1;
  assert.throws(()=>assertVertexColorPreservation(before,encode(json,payload)),/non-geometric bytes/);
  payload[72] ^= 1;
  payload[88] ^= 1;
  assert.throws(()=>assertVertexColorPreservation(before,encode(json,payload)),/non-geometric bytes/);
  payload[88] ^= 1;
  delete json.meshes[0].primitives[0].attributes.COLOR_1;
  assert.throws(()=>assertVertexColorPreservation(before,encode(json,payload)),/topology or metadata/);
});

test('growth declines colored geometry with shared or lossy buffer layouts',()=>{
  const {json,payload} = fixture();
  json.bufferViews[2].byteOffset = 32;
  assert.throws(()=>validateSource(encode(json,payload)),/shared geometry buffer range/);
  json.bufferViews[2].byteOffset = 72;
  json.accessors[3].sparse = {};
  assert.throws(()=>validateSource(encode(json,payload)),/sparse accessors/);
});

test('only exact neutral white permits an unverified native color roundtrip',()=>{
  const {json,payload} = fixture();
  assert.equal(vertexColorsAreNeutral(encode(json,payload),json),false);
  payload.fill(255,72,84);
  for (let i=0;i<9;i++) payload.writeFloatLE(1,84+i*4);
  assert.equal(vertexColorsAreNeutral(encode(json,payload),json),true);
  payload.writeFloatLE(0.95,84);
  assert.equal(vertexColorsAreNeutral(encode(json,payload),json),false);
});

test('colored sources with malformed bounds or sparse aliases fail closed',()=>{
  const {json,payload} = fixture();
  json.accessors[2].byteOffset = 4;
  assert.throws(()=>validateSource(encode(json,payload)),/color buffer range/);
  delete json.accessors[2].byteOffset;
  json.accessors.push({bufferView:2,componentType:5121,type:'VEC4',count:3,sparse:{count:1,indices:{bufferView:0},values:{bufferView:1}}});
  assert.throws(()=>validateSource(encode(json,payload)),/sparse accessors/);
});

test('AR compatibility guards all direct conversions of nonneutral authored colors',async()=>{
  const {json,payload} = fixture();
  const source = encode(json,payload);
  assert.throws(()=>assertArVertexColorCompatibility(source),/USDZ vertex color parity/);
  const {generateArDerivative} = require('../lib/growthArDerivative');
  await assert.rejects(generateArDerivative(source,'unused',{heightFt:1,spreadFt:1}),/USDZ vertex color parity/);
  payload.fill(255,72,84);
  for (let i=0;i<9;i++) payload.writeFloatLE(1,84+i*4);
  assert.equal(assertArVertexColorCompatibility(encode(json,payload)),true);
});

test('AR conversion can validate secondary data independently of neutral primary shading',()=>{
  const {json,payload} = fixture();
  payload.fill(255,72,84);
  const bytes = encode(json,payload);
  assert.equal(vertexColorsAreNeutral(bytes,json),false);
  assert.equal(vertexColorsAreNeutral(bytes,json,'COLOR_0'),true);
  assert.equal(assertArVertexColorCompatibility(bytes),true);
  payload[75] = 128; // Primary alpha also modulates the glTF material.
  assert.throws(()=>assertArVertexColorCompatibility(encode(json,payload)),/primary material modulation/);
});
