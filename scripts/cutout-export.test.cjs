const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {PlantWorkspace}=require('../lib/plantEnhancement');
const {exportAccepted}=require('../lib/plantExport');
const {normalizeCutoutExport}=require('../lib/cutoutExport');

test('rejects unsafe sizes and incompatible unchanged encoding',()=>{
  for(const options of [{size:'custom',width:8192,height:8192,compression:'standard'},{size:'custom',width:0,height:512,compression:'standard'},{format:'webp-lossy',compression:'preserve'},{size:'512',compression:'preserve'},{format:'webp-lossy',compression:'standard',quality:101}]) assert.throws(()=>normalizeCutoutExport(options));
});
const fixture=process.env.PLANT_CUTOUT_EXPORT_FIXTURE;
test('actual reviewed transparent plant exports original and presets, custom canvas and compression without modifying master', {skip:!fixture}, async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cutout-export-test-'));
  const ws=new PlantWorkspace(path.join(dir,'workspace'));
  const out=process.env.PLANT_CUTOUT_EXPORT_OUTPUT||path.join(dir,'exports');
  await fs.mkdir(out,{recursive:true});
  const src=await fs.readFile(fixture);
  try {
    const asset=await ws.importBytes({bytes:src,ext:'.png',name:'actual-fern.png'},{catalogRecordId:'birds-nest-fern',catalogAssetId:'birds-nest-fern:cutout:0'});
    await assert.rejects(exportAccepted(ws,asset.assetId,out),/review decision/);
    await ws.decide(asset.assetId,asset.originalVersionId,'accept');
    const original=await exportAccepted(ws,asset.assetId,out);
    assert.deepEqual(await fs.readFile(original.acceptedPath),src);
    const cases=[
      {size:'512',format:'png',compression:'fast'},
      {size:'1024',format:'png',compression:'maximum'},
      {size:'custom',width:640,height:800,format:'png',compression:'standard'},
      {size:'1024',format:'webp-lossless',compression:'standard'},
      {size:'1024',format:'webp-lossy',quality:80,compression:'maximum'},
    ];
    const results=[];
    for(const cutout of cases){
      const result=await exportAccepted(ws,asset.assetId,out,{cutout});
      const e=result.receipt.files.accepted;
      assert.equal(result.receipt.catalogRecordId,'birds-nest-fern');
      assert.equal(result.receipt.catalogAssetId,'birds-nest-fern:cutout:0');
      assert.equal(e.decodedAlphaVerified,true);
      assert.ok(e.transparentPixels>0);
      assert.equal(e.losslessVisibleRGB,cutout.format!=='webp-lossy');
      assert.equal(e.masterUnchanged,true);
      if(cutout.size==='custom'){assert.equal(e.width,640);assert.equal(e.height,800);assert.ok(e.contentDimensions[1]<800);}
      else assert.equal(Math.max(e.width,e.height),Number(cutout.size));
      assert.deepEqual(await fs.readFile(path.join(result.directory,result.receipt.files.acceptedSource)),src);
      results.push({settings:cutout,path:result.acceptedPath,receipt:result.receiptPath,evidence:e});
    }
    assert.deepEqual((await ws.readVersion(asset.assetId,asset.originalVersionId)).bytes,src);
    await fs.writeFile(path.join(out,'cutout-export-results.json'),JSON.stringify(results,null,2));
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});
