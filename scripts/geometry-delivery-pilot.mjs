/** Controlled delivery and held-geometry experiments. Source and exact evidence retained. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { compileEditGeometry } from '../lib/editGeometry.mjs';
import { compileGeometryDelivery } from '../lib/geometryDelivery.mjs';
import { compileKtxDelivery, ktxImageColorSafe } from '../lib/ktxDelivery.mjs';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
const digest=b=>createHash('sha256').update(b).digest('hex');
const stats=b=>({sha256:digest(b),bytes:b.length,wireBytes:Math.min(b.length,gzipSync(b,{level:6}).length)});
const json=async p=>JSON.parse(await fs.readFile(p,'utf8'));
const write=(p,v)=>fs.writeFile(p,JSON.stringify(v,null,2)+'\n');
const runtime={node:process.versions.node,zlib:process.versions.zlib};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const validId=s=>typeof s==='string'&&/^[a-z0-9][a-z0-9-]*$/.test(s);
const gates={foregroundMAE:4,foregroundIoU:.97,globalDisagreement:.035,localDisagreement:.15,minTilePixels:64,controlIoU:.90,revealedIoU:.90,minRevealPixels:64,localColorMAE:12,localColorIoU:.90,sparseCoverageMismatch:4};
const defaults={resolution:512,viewSet:'training',thresholds:gates,measureTiming:false,models:[]};
async function newDir(p){await fs.mkdir(p,{recursive:true});if((await fs.readdir(p)).length)throw new Error('Output directory must be empty');}
function checkReport(report,viewSet){
 if(report.schemaVersion!==2||report.gateVersion!=='edit-aware-fidelity-v2'||!report.complete||report.error||report.options.viewSet!==viewSet||report.options.resolution!==512)throw new Error('Unexpected or incomplete 512px gate');
 const t=report.options.thresholds;
 if(t.foregroundMAE!==4||t.foregroundIoU!==.97||t.globalDisagreement!==.035||t.localDisagreement!==.15||t.controlIoU!==.90||t.revealedIoU!==.90||t.minRevealPixels!==64||t.minTilePixels!==64||t.localColorMAE!==12||t.localColorIoU!==.90||t.sparseCoverageMismatch!==4)throw new Error('Gate changed');
}
const modelPassed=m=>m?.rawRepeatPass&&m.partitionParityPass&&m.plantedMutation?.detected&&m.smallControlMutation?.detected&&!m.error;
const matching=(m,entry)=>modelPassed(m)&&same(m.controls,entry.controls)&&m.inputs.original.sha256===entry.source.sha256&&m.inputs.reference.sha256===entry.reference.sha256;
const testedProfile=(m,p)=>m?.profiles.find(x=>x.id===p.id&&x.pass&&!x.error)&&m.inputs.profiles.find(x=>x.id===p.id)?.file.sha256===p.fileStats.sha256;

async function repairPrepare(planPath,output){
 const plan=await json(planPath);await newDir(output);
 const manifest={...defaults,models:[]},receipt={runtime,models:[]};
 const profiles=[{id:'gentle',ratio:.8,error:.0008,attributeWeight:6,lockBorder:true},{id:'attribute',ratio:.65,error:.0012,attributeWeight:10,lockBorder:false},{id:'balanced',ratio:.75,error:.001,attributeWeight:8,lockBorder:false}];
 for(const model of plan.models){
  if(!validId(model.id)||!model.original)throw new Error('Invalid repair model');
  const original=await fs.readFile(model.original);if(digest(original)!==model.sha256)throw new Error('Original SHA mismatch');
  const folder=path.join(output,model.id);await fs.mkdir(folder);
  const result=await compileEditGeometry(original,{maxControls:model.maxControls,profiles});
  if(!result.receipt.controls.length)throw new Error('No editable controls');
  const reference=path.join(folder,'reference.glb');await fs.writeFile(reference,result.referenceBytes);
  const entry={id:model.id,original:model.original,reference,controls:result.receipt.controls.map(c=>c.id),profiles:[]};
  const source=stats(original),ref=stats(result.referenceBytes),row={...entry,source,reference:ref,referenceFile:reference,sourceTriangles:result.receipt.source.occurrenceTriangles,profiles:[]};
  const candidates=[...result.candidates];
  if(model.id==='rodin-37k'){
   const small=[...result.receipt.controls].sort((a,b)=>a.sourceTriangles-b.sourceTriangles)[0];
   const mixed=await compileEditGeometry(original,{maxControls:model.maxControls,profiles:[{id:'protect-small',ratio:.75,error:.001,attributeWeight:8,lockBorder:false}],fallbackByProfile:{'protect-small':[small.id]}});
   if(digest(mixed.referenceBytes)!==ref.sha256||!same(mixed.receipt.controls.map(c=>c.id),entry.controls))throw new Error('Mixed reference changed');
   candidates.push(...mixed.candidates);
  }
  for(const c of candidates){const file=path.join(folder,c.id+'.glb');await fs.writeFile(file,c.bytes);entry.profiles.push({id:c.id,file});row.profiles.push({id:c.id,file,fileStats:stats(c.bytes),triangles:c.receipt.stats.occurrenceTriangles,receipt:c.receipt});}
  manifest.models.push(entry);receipt.models.push(row);console.log('REPAIR PREPARED',model.id,row.profiles.map(p=>`${p.id}:${p.triangles}`).join(' '));
 }
 await write(path.join(output,'compile.json'),receipt);await write(path.join(output,'manifest.json'),manifest);
}
async function freezeRepair(compilePath,reportPath,output){
 const compiled=await json(compilePath),report=await json(reportPath);checkReport(report,'training');await newDir(output);
 const manifest={...defaults,viewSet:'delivery',models:[]},receipt={trainingSHA256:digest(await fs.readFile(reportPath)),runtime,models:[]};
 for(const model of compiled.models){
  const m=report.models.find(r=>r.id===model.id);if(!matching(m,model)){console.log('HELD REPAIR BASELINE',model.id);continue;}
  const best=model.profiles.filter(p=>testedProfile(m,p)&&model.sourceTriangles-p.triangles>=100&&(model.sourceTriangles-p.triangles)/model.sourceTriangles>=.01).sort((a,b)=>a.triangles-b.triangles||a.fileStats.wireBytes-b.fileStats.wireBytes)[0];
  if(!best){console.log('HELD REPAIR NO PASS',model.id);continue;}
  manifest.models.push({id:model.id,original:model.original,reference:model.referenceFile,controls:model.controls,profiles:[{id:best.id,file:best.file}]});receipt.models.push({...model,profiles:[best]});console.log('FROZEN REPAIR',model.id,best.id,best.triangles);
 }
 await write(path.join(output,'freeze.json'),receipt);await write(path.join(output,'manifest.json'),manifest);
}
async function prepareDelivery(planPath,output,encoderPath){
 const plan=await json(planPath);await newDir(output);
 const manifest={...defaults,models:[]},ledger={status:'research candidates',runtime,models:[]};
 for(const model of plan.models){
  if(!validId(model.id)||!Array.isArray(model.controls)||!model.controls.length)throw new Error('Invalid delivery model');
  const baseline=await fs.readFile(model.baseline),original=await fs.readFile(model.original),reference=await fs.readFile(model.reference);
  const row={id:model.id,original:model.original,referenceFile:model.reference,baseline:model.baseline,controls:model.controls,source:stats(original),reference:stats(reference),baselineStats:stats(baseline),profiles:[]};
  if(row.baselineStats.sha256!==model.baselineSha256||row.source.sha256!==model.sourceSha256||row.reference.sha256!==model.referenceSha256)throw new Error('Pinned baseline/source/reference SHA mismatch');
  const dir=path.join(output,model.id);await fs.mkdir(dir);
  const entry={id:model.id,original:model.original,reference:model.reference,controls:model.controls,profiles:[]};
  // The current accepted input is a control candidate and a comparison baseline for delivery.
  const add=async(id,bytes,receipt)=>{const file=path.join(dir,id+'.glb');await fs.writeFile(file,bytes);const fileStats=stats(bytes);row.profiles.push({id,file,fileStats,receipt});entry.profiles.push({id,file});};
  ledger.models.push(row);
  await add('baseline',baseline,{status:'prior validated or exact source partition'});
  for(const profile of ['meshopt-exact','meshopt-cache','webp-lossless','webp-quality']){
   const result=await compileGeometryDelivery(baseline,{profile,webpQuality:95});
   if(result.receipt.sourceSha256!==row.baselineStats.sha256)throw new Error('Transport source mismatch');
   if(digest(result.candidateBytes)===row.baselineStats.sha256){row.profiles.push({id:profile,skipped:true,receipt:result.receipt});continue;}
   await add(profile,result.candidateBytes,result.receipt);
  }
  // Expensive GPU texture compression runs only on the declared representative inputs.
  for(const profile of (model.ktxProfiles??[])){
   try{
    const result=await compileKtxDelivery(baseline,{encoderPath,profile,threads:4});
    if(!result.receipt.accepted){row.profiles.push({id:profile,skipped:true,receipt:result.receipt});continue;}
    const encoded=await compileGeometryDelivery(result.bytes,{profile:'meshopt-exact'});
    if(encoded.receipt.sourceSha256!==result.receipt.candidateSHA256)throw new Error('KTX-to-meshopt source mismatch');
    await add(profile,encoded.bytes,{ktx:result.receipt,meshopt:encoded.receipt});
   }catch(error){row.profiles.push({id:profile,skipped:true,error:String(error)});}
  }
  manifest.models.push(entry);await write(path.join(output,'compile.json'),ledger);await write(path.join(output,'manifest.json'),manifest);console.log('DELIVERY PREPARED',model.id,row.profiles.map(p=>p.skipped?`${p.id}:held`:`${p.id}:${p.fileStats.wireBytes}`).join(' '));
 }
}
async function freezeDelivery(compilePath,reportPath,output){
 const ledger=await json(compilePath),report=await json(reportPath);checkReport(report,'training');await newDir(output);
 const manifest={...defaults,viewSet:'delivery',models:[]},perf={...defaults,viewSet:'delivery',measureTiming:true,timingResolutions:[512,1024],timingRounds:6,timingFramesPerBatch:12,models:[]},frozen={runtime,trainingSHA256:digest(await fs.readFile(reportPath)),models:[]};
 for(const row of ledger.models){
  const m=report.models.find(x=>x.id===row.id);
  if(!matching(m,row)){console.log('HELD DELIVERY BASELINE',row.id);continue;}
  const baseline=row.profiles.find(p=>p.id==='baseline');
  if(!testedProfile(m,baseline)){console.log('HELD PREVIOUS DELIVERY BASELINE',row.id);continue;}
  const candidates=row.profiles.filter(p=>!p.skipped&&p.id!=='baseline'&&testedProfile(m,p)&&p.fileStats.wireBytes<row.baselineStats.wireBytes&&p.fileStats.bytes<row.baselineStats.bytes).sort((a,b)=>a.fileStats.wireBytes-b.fileStats.wireBytes);
  const best=candidates[0]??baseline;
  // Frozen candidate is evaluated against the actual source/reference, never just its compressed baseline.
  manifest.models.push({id:row.id,original:row.original,reference:row.referenceFile,controls:row.controls,profiles:[{id:best.id,file:best.file}]});
  // Matched speed experiment isolates encoding and runtime batching from geometry reduction.
  perf.models.push({id:row.id,original:baseline.file,reference:baseline.file,controls:row.controls,profiles:[{id:'batch-control',file:baseline.file,batchedControls:true},{id:'delivery-'+best.id,file:best.file},{id:'batched-'+best.id,file:best.file,batchedControls:true}]});
  frozen.models.push({id:row.id,source:row.source,reference:row.reference,baseline:row.baselineStats,controls:row.controls,best,alternativeCandidates:candidates.map(p=>({id:p.id,fileStats:p.fileStats}))});console.log('FROZEN DELIVERY',row.id,best.id,row.baselineStats.wireBytes,best.fileStats.wireBytes);
 }
 await write(path.join(output,'manifest.json'),manifest);await write(path.join(output,'performance-manifest.json'),perf);
 frozen.compileSHA256=digest(await fs.readFile(compilePath));
 frozen.manifestSHA256=digest(await fs.readFile(path.join(output,'manifest.json')));
 frozen.performanceManifestSHA256=digest(await fs.readFile(path.join(output,'performance-manifest.json')));
 await write(path.join(output,'frozen.json'),frozen);
}

async function validateKtx(row,best,profile){
 const proof=best.receipt.ktx;
 if(!proof)return true;
 if(proof.sourceSHA256!==row.baselineStats.sha256||best.receipt.meshopt.sourceSha256!==proof.candidateSHA256)return false;
 const io=new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({'meshopt.decoder':MeshoptDecoder});
 await MeshoptDecoder.ready;
 const doc=await io.readBinary(await fs.readFile(row.baseline));
 const sourceTextures=doc.getRoot().listTextures();
 const decoded=profile.rendered.textureInventory.filter(texture=>texture.mimeType==='image/ktx2');
 for(const item of proof.textures.filter(texture=>texture.converted)){
  const source=sourceTextures[item.index];
  if(!source||digest(source.getImage())!==item.sourceSHA256||!await ktxImageColorSafe(source.getImage(),item.mime,item.transfer))return false;
  if(!decoded.some(texture=>texture.isCompressedTexture&&texture.width===item.dimensions[0]&&texture.height===item.dimensions[1]&&texture.decodedMipLevels===item.levels&&texture.decodedMipBytes>0&&texture.colorSpace===(item.transfer==='srgb'?'srgb':'')))return false;
 }
 return decoded.length>0&&decoded.every(texture=>texture.isCompressedTexture);
}

async function confirmDelivery(compilePath,trainingPath,frozenDirectory,confirmationPath,outputPath){
 const manifestPath=path.join(frozenDirectory,'manifest.json');
 const frozenPath=path.join(frozenDirectory,'frozen.json');
 const [compiled,training,frozen,manifest,confirmation]=await Promise.all([json(compilePath),json(trainingPath),json(frozenPath),json(manifestPath),json(confirmationPath)]);
 checkReport(training,'training');checkReport(confirmation,'delivery');
 const compileSHA256=digest(await fs.readFile(compilePath)),trainingSHA256=digest(await fs.readFile(trainingPath)),manifestSHA256=digest(await fs.readFile(manifestPath));
 if(frozen.trainingSHA256!==trainingSHA256||(frozen.compileSHA256&&frozen.compileSHA256!==compileSHA256)||(frozen.manifestSHA256&&frozen.manifestSHA256!==manifestSHA256)||path.resolve(confirmation.manifest)!==path.resolve(manifestPath))throw new Error('Frozen evidence hash or manifest path mismatch');
 const receipt={runtime,compileSHA256,trainingSHA256,manifestSHA256,frozenSHA256:digest(await fs.readFile(frozenPath)),confirmationSHA256:digest(await fs.readFile(confirmationPath)),models:[]};
 for(const row of compiled.models){
  const choice=frozen.models.find(item=>item.id===row.id);
  if(!choice){receipt.models.push({id:row.id,status:'held',reason:'No eligible training winner'});continue;}
  const candidate=row.profiles.find(item=>item.id===choice.best.id);
  const train=training.models.find(item=>item.id===row.id);
  const final=confirmation.models.find(item=>item.id===row.id);
  const declaration=manifest.models.find(item=>item.id===row.id);
  if(!candidate||!same(candidate.fileStats,choice.best.fileStats)||!same(row.baselineStats,choice.baseline)||!matching(train,row)||!testedProfile(train,candidate)||!declaration||!same(declaration.controls,row.controls)||declaration.original!==row.original||declaration.reference!==row.referenceFile||declaration.profiles.length!==1||declaration.profiles[0].file!==candidate.file||declaration.profiles[0].id!==candidate.id)throw new Error('Frozen selection mismatch for '+row.id);
  for(const [file,expected] of [[row.original,row.source],[row.referenceFile,row.reference],[row.baseline,row.baselineStats],[candidate.file,candidate.fileStats]])if(!same(stats(await fs.readFile(file)),expected))throw new Error('Evidence file changed: '+file);
  const profile=final?.profiles.find(item=>item.id===candidate.id);
  const passed=matching(final,row)&&testedProfile(final,candidate)&&await validateKtx(row,candidate,profile);
  receipt.models.push({id:row.id,status:passed?(candidate.id==='baseline'?'retained-baseline':'confirmed-delivery'):'held',profile:candidate.id,source:row.source,baseline:row.baselineStats,candidate:candidate.fileStats,file:candidate.file,reason:passed?'Fresh source-relative delivery evidence passed':'Fresh visual or texture evidence failed'});
 }
 await fs.writeFile(outputPath,JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
 console.log('CONFIRMED DELIVERY',receipt.models.map(row=>`${row.id}:${row.status}`).join(' '));
}
const [action,...args]=process.argv.slice(2);
if(action==='repair-prepare'&&args.length===2)await repairPrepare(args[0],args[1]);
else if(action==='repair-freeze'&&args.length===3)await freezeRepair(args[0],args[1],args[2]);
else if(action==='prepare'&&args.length===3)await prepareDelivery(...args);
else if(action==='freeze'&&args.length===3)await freezeDelivery(...args);
else if(action==='confirm'&&args.length===5)await confirmDelivery(...args);
else throw new Error('Usage: geometry-delivery-pilot.mjs repair-prepare PLAN OUTPUT | repair-freeze COMPILE REPORT OUTPUT | prepare PLAN OUTPUT KTX_ENCODER | freeze COMPILE REPORT OUTPUT | confirm COMPILE TRAINING FROZEN_DIRECTORY CONFIRMATION OUTPUT_JSON');
