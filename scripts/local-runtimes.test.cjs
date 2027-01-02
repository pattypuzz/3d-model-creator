const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const runtimes = require('../lib/localRuntimes');

async function file(destination, contents, mode = 0o600) {
  await fs.mkdir(path.dirname(destination), {recursive:true});
  await fs.writeFile(destination, contents, {mode});
}

test('fresh profile diagnostics, managed executables, malformed weights, and reference-guided worker environment', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'creator-local-runtime-'));
  const saved = {...process.env};
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    console.log(`Isolated fixture retained at ${home}`);
  });
  for (const name of Object.keys(process.env)) if (/^ISCAPE_PLANT_|^ISCAPE_MLX_PYTHON$|^ISCAPE_CWEBP$/.test(name)) delete process.env[name];
  process.env.HOME = home;
  process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  const root = runtimes.runtimeRoot();
  assert.equal(root, path.join(home,'Library','Application Support','3D Model Creator','Runtimes'));
  const installed = await runtimes.diagnostics();
  assert.deepEqual([installed.imagePython,installed.detail,installed.matte,installed.mlx],[false,false,false,false]);
  await file(path.join(root,'bin','cwebp'),'#!/bin/sh\nexit 0\n',0o700);
  assert.equal(runtimes.cwebpExecutable(),path.join(root,'bin','cwebp'));

  // Neither a directory masquerading as the checkpoint nor a command that
  // exits successfully without identifying as the Python probe may look configured.
  const detailPython=path.join(root,'swinir','.venv/bin/python');
  const detailWeights=path.join(root,'swinir','001_classicalSR_DF2K_s64w8_SwinIR-M_x2.pth');
  await file(detailPython,'#!/bin/sh\nexit 0\n',0o700);
  await fs.mkdir(detailWeights);
  assert.equal(runtimes.detailRuntime(),null);
  const fakeCheckpoint=path.join(root,'swinir','test-checkpoint.pth');
  await file(fakeCheckpoint,'fixture only');
  process.env.ISCAPE_PLANT_SUPERRES_MODEL=fakeCheckpoint;
  assert.equal(runtimes.detailRuntime().weights,fakeCheckpoint);
  assert.equal((await runtimes.diagnostics()).detail,false);

  const mflux=path.join(root,'mflux');
  const matting=path.join(root,'matting');
  const mattePython=path.join(matting,'.venv/bin/python');
  await file(mattePython,'#!/bin/sh\nexit 1\n',0o700);
  await file(path.join(matting,'birefnet-matting.onnx'),'fixture only');
  assert.equal(runtimes.mattingRuntime().root,matting);
  assert.equal((await runtimes.diagnostics()).matte,false);
  await file(path.join(mflux,'.venv/bin/mflux-generate-flux2-edit'),'#!/bin/sh\nexit 1\n',0o700);
  await fs.mkdir(path.join(mflux,'weights','flux2-klein-4b-q4'),{recursive:true});
  const worker = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[6] !== 'regenerate' || process.env.ISCAPE_PLANT_MATTING_HOME !== ${JSON.stringify(matting)}) process.exit(2);
fs.writeFileSync(process.argv[4], fs.readFileSync(process.argv[3]));
fs.writeFileSync(path.join(path.dirname(process.argv[4]), 'receipt.json'), JSON.stringify({ fakeWorker:true }));
`;
  await file(path.join(mflux,'.venv/bin/python'),worker,0o700);
  const growth = require('../lib/plantGrowth');
  t.mock.method(growth,'checkResources',async()=>{});
  const {runAi}=require('../lib/plantAi');
  const result=await runAi({
    root:path.join(home,'workspace'),
    load:async()=>({manifest:{kind:'cutout',plantName:'Fixture',botanicalName:'Fixture'}}),
    readVersion:async()=>({bytes:Buffer.from('exact input fixture'),version:{fileName:'fixture.png'}}),
    createImageCandidate:async(_assetId,_parentVersionId,recipe,image,evidence)=>{
      assert.equal(recipe,'regenerate');
      assert.equal(image.toString(),'exact input fixture');
      assert.equal(evidence.fakeWorker,true);
      return {versions:[{versionId:'fake-candidate'}]};
    },
  },'fixture','parent','regenerate');
  assert.equal(result.versions[0].versionId,'fake-candidate');
});

// Run the real Pillow/NumPy workers using a managed matting-only interpreter.
// The wrapper redirects solely to an existing operator-provided local Python.
const actualImagePython = process.env.ISCAPE_PLANT_PYTHON || runtimes.imagePython();
test('matting-only image environment supports deterministic PBR maps and alpha-locked texture edits', {skip:!actualImagePython}, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'creator-matting-only-'));
  const saved = {...process.env};
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    console.log(`Matting-only fixture retained at ${home}`);
  });
  for (const name of Object.keys(process.env)) if (/^ISCAPE_PLANT_|^ISCAPE_MLX_PYTHON$|^ISCAPE_CWEBP$/.test(name)) delete process.env[name];
  process.env.HOME=home;
  process.env.PATH='/usr/bin:/bin:/usr/sbin:/sbin';
  const matting=path.join(runtimes.runtimeRoot(),'matting');
  const python=path.join(matting,'.venv/bin/python');
  await file(python,`#!${process.execPath}\nconst result=require('node:child_process').spawnSync(${JSON.stringify(actualImagePython)},process.argv.slice(2),{stdio:'inherit'});\nprocess.exitCode=result.status??1;\n`,0o700);
  assert.equal(runtimes.imagePython(),python);
  assert.equal((await runtimes.diagnostics()).imagePython,true);
  const sharp=require('sharp');
  const original=await sharp({create:{width:16,height:16,channels:4,background:{r:85,g:140,b:50,alpha:.5}}}).png().toBuffer();
  const edited=await sharp({create:{width:16,height:16,channels:4,background:{r:120,g:90,b:30,alpha:1}}}).png().toBuffer();
  const {Document,NodeIO}=await import('@gltf-transform/core');
  const document=new Document(), buffer=document.createBuffer();
  const position=document.createAccessor().setType('VEC3').setArray(new Float32Array([0,0,0,1,0,0,0,1,0])).setBuffer(buffer);
  const uv=document.createAccessor().setType('VEC2').setArray(new Float32Array([0,0,1,0,0,1])).setBuffer(buffer);
  const texture=document.createTexture().setImage(original).setMimeType('image/png');
  const material=document.createMaterial().setBaseColorTexture(texture).setAlphaMode('MASK').setAlphaCutoff(.5);
  const primitive=document.createPrimitive().setAttribute('POSITION',position).setAttribute('TEXCOORD_0',uv).setMaterial(material);
  const mesh=document.createMesh().addPrimitive(primitive);
  document.createScene().addChild(document.createNode().setMesh(mesh));
  const glb=Buffer.from(await new NodeIO().writeBinary(document));
  const {derivePbr}=require('../lib/plantPbr');
  const {swapBaseColor,extractBaseColor}=require('../lib/plantTexture');
  const pbr=await derivePbr(glb,{materialIndex:0,profile:'leaf',maps:['normal','roughness']});
  assert.equal(pbr.evidence.originalGeometryAndUVsPreserved,true);
  assert.equal(pbr.evidence.originalAlphaPreserved,true);
  assert.deepEqual(Object.keys(pbr.evidence.maps).sort(),['normal','roughness']);
  const swap=await swapBaseColor(glb,0,edited);
  assert.equal(swap.evidence.preservedTextureAlpha,true);
  const pixels=await sharp(extractBaseColor(swap.output,0).bytes).ensureAlpha().raw().toBuffer();
  const originalPixels=await sharp(original).ensureAlpha().raw().toBuffer();
  const expected=Buffer.from(originalPixels);
  for(let offset=0;offset<expected.length;offset+=4){
    expected[offset]=120;expected[offset+1]=90;expected[offset+2]=30;
  }
  assert.deepEqual(pixels,expected);
});
