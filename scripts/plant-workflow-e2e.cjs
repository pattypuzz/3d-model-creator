/** Run against the real read-only playground catalog using an isolated Electron profile. */
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const repo = path.resolve(__dirname, '..');
const output = process.argv[2];
const shots = process.argv[3];
if (!output || !shots) throw new Error('Provide explicit benchmark output and screenshot directories.');

(async () => {
  const root = process.argv[4] ? await fs.realpath(process.argv[4]) : await fs.mkdtemp(path.join(output, 'ui-workflow-'));
  assert.equal(path.dirname(root),await fs.realpath(output));
  for (const name of ['userData','documents','exports']) await fs.mkdir(path.join(root,name),{recursive:true});
  await fs.mkdir(shots,{recursive:true});
  console.log('Evidence root:',root);
  const app = await _electron.launch({executablePath:require('electron'), args:[repo], env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:45000});
  const page = await app.firstWindow();
  page.on('pageerror', error=>console.log('PAGE ERROR:',error.message));
  page.on('console', message=>{ if(message.type()==='error') console.log('RENDERER:',message.text()); });
  const click=id=>page.locator('#'+id).click();
  const tab=name=>page.locator('[data-tab="'+name+'"]').click();
  const list=()=>page.evaluate(()=>window.gen3d.plantList());
  const evidence=()=>page.locator('#plant-evidence').innerText();
  const saveShot=name=>page.screenshot({path:path.join(shots,name+'.png')});
  const waitText=async(id,pattern,timeout=60000)=>{
    const deadline=Date.now()+timeout;
    let last='';
    while(Date.now()<deadline){
      last=await page.locator('#'+id).innerText();
      if(new RegExp(pattern).test(last))return;
      await new Promise(resolve=>setTimeout(resolve,300));
    }
    throw new Error(id+' timed out: '+last);
  };
  async function selectAsset(id) {
    await tab('enhance');
    await page.locator('#plant-select').selectOption(id);
    await waitText('plant-evidence','Original version verified|Saved decision|Preview unavailable');
    assert.match(await evidence(),/Original version verified|Saved decision/);
  }
  async function importCatalog(slug,assetIds){
    await tab('catalog');
    await page.locator('#catalog-search').fill(slug);
    await page.getByRole('button',{name:'Find plant',exact:true}).click();
    await page.locator('#catalog-results').getByText(new RegExp(slug)).waitFor();
    await page.locator('#catalog-results').getByRole('button',{name:'Select',exact:true}).click();
    const boxes=page.locator('#catalog-detail input[type=checkbox]');
    for(const box of await boxes.all()){if(await box.isChecked()) await box.uncheck();}
    for(const id of assetIds) await page.locator('input[value="'+id+'"]').check();
    await page.getByRole('button',{name:'Import selected assets'}).click();
    await page.locator('#plant-enhance').waitFor({timeout:120000});
    const imported=(await list()).filter(a=>assetIds.includes(a.catalogAssetId));
    assert.equal(imported.length,assetIds.length);
    return imported;
  }
  async function reviewCandidate(asset,recipe,decision,shot,alreadyCreated=false){
    if(!alreadyCreated){
    await waitText('plant-job-status','Candidate ready|Error|failed|busy|unavailable|could not|cannot|timed out|No candidate',420000);
    const status=await page.locator('#plant-job-status').innerText();
    assert.match(status,/Candidate ready/,status);
    }
    const pending=(await list()).find(a=>a.assetId===asset.assetId).versions.findLast(v=>v.recipe===recipe);
    assert.ok(pending);
    await tab('review');
    const row=page.locator('.plant-review-row').filter({hasText:asset.catalogAssetId});
    await row.getByRole('button',{name:'Review before & after'}).click();
    const deadline=Date.now()+60000;
    let ready=false;
    while(Date.now()<deadline){
      const selected=await page.locator('#plant-version-select').inputValue();
      const text=await evidence();
      if(selected===pending.versionId&&/Compared .*Inspect both views/.test(text)){
        await new Promise(resolve=>setTimeout(resolve,400));
        if(/Compared .*Inspect both views/.test(await evidence())){ready=true;break;}
      }
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    assert.ok(ready,await evidence());
    assert.equal(await page.locator('#plant-save-decision').isDisabled(),true);
    await saveShot(shot);
    if(asset.kind==='model3d') {
      assert.equal(await page.locator('#plant-before canvas').count(),1);
      assert.equal(await page.locator('#plant-after canvas').count(),1);
    } else {
      assert.equal(await page.locator('#plant-before img').evaluate(im=>im.naturalWidth>0),true);
      assert.equal(await page.locator('#plant-after img').evaluate(im=>im.naturalWidth>0),true);
    }
    await click(decision==='accept'?'plant-accept':'plant-keep');
    await click('plant-save-decision');
    await waitText('plant-job-status','Review decision saved');
    const updated=(await list()).find(a=>a.assetId===asset.assetId);
    assert.equal(updated.decisions.at(-1).action,decision);
    assert.equal(updated.versions.at(-1).recipe,recipe);
    assert.equal(updated.acceptedVersionId,decision==='accept'?updated.versions.at(-1).versionId:asset.acceptedVersionId);
    console.log('REVIEW',asset.catalogAssetId,recipe,decision,updated.versions.at(-1).sha256);
    return updated;
  }
  async function exportAsset(asset){
    const before=await fs.readdir(path.join(root,'exports'));
    await click('plant-export');
    await waitText('plant-export-status','Exported to|AR conversion failed|Error|failed',600000);
    const status=await page.locator('#plant-export-status').innerText();
    const files=await fs.readdir(path.join(root,'exports'));
    const added=files.filter(name=>!before.includes(name));
    assert.equal(added.length,1,status);
    const location=path.join(root,'exports',added[0]);
    const receipt=JSON.parse(await fs.readFile(path.join(location,'receipt.json'),'utf8'));
    assert.equal(receipt.acceptedVersion.versionId,asset.acceptedVersionId);
    assert.equal(receipt.originalVersion.sha256,asset.versions[0].sha256);
    console.log('EXPORT',location,receipt.files.ar?.status||'2D/GLB',status.slice(0,120));
    return receipt;
  }
  try {
    await app.evaluate(({app,dialog},testRoot)=>{
      if(app.getPath('userData')!==testRoot+'/userData')throw new Error('QA profile isolation failed');
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[testRoot+'/exports']});
    },root);
    assert.ok(await page.evaluate(()=>Boolean(window.gen3d)));
    const initial=(await list()).filter(a=>a.catalogRecordId==='birds-nest-fern');
    const paired=initial.length===2?initial:await importCatalog('birds-nest-fern',['birds-nest-fern:cutout:0','birds-nest-fern:model:2']);
    const fern=paired.find(a=>a.kind==='cutout'),model=paired.find(a=>a.kind==='model3d');
    assert.ok(fern&&model);
    assert.ok(model.arReference, "Expected paired catalog AR asset");
    console.log('IMPORT',fern.catalogAssetId,model.catalogAssetId,'AR reference',Boolean(model.arReference));
    let edited=model;
    if(!model.decisions.length){
      await selectAsset(model.assetId);
      await page.locator('#plant-alpha').selectOption('MASK');
      await page.locator('#plant-alpha-cutoff').fill('0.3');
      await page.locator('#plant-rough').fill('1');
      await page.locator('#plant-metal').fill('0');
      await click('plant-run-material');
      edited=await reviewCandidate(model,'material','accept','03-model-review');
    }
    if(!fern.decisions.length){
      await selectAsset(fern.assetId);
      await click('plant-run-restore');
      const kept=await reviewCandidate(fern,'restore','reject','01-fern-restore');
      await exportAsset(kept);
    }
    const [grass]=(await list()).filter(a=>a.catalogAssetId==='blue-oat-grass:cutout:0').length?
      (await list()).filter(a=>a.catalogAssetId==='blue-oat-grass:cutout:0'):await importCatalog('blue-oat-grass',['blue-oat-grass:cutout:0']);
    if(!grass.decisions.length){
      await selectAsset(grass.assetId);
      await click('plant-run-regenerate');
      const generated=await reviewCandidate(grass,'regenerate','accept','02-grass-regenerate');
      const png=await exportAsset(generated);
      assert.ok(png.files.accepted.hasAlpha);
    }
    await selectAsset(model.assetId);
    const existingReceipts=await Promise.all((await fs.readdir(path.join(root,'exports'))).map(name=>fs.readFile(path.join(root,'exports',name,'receipt.json'),'utf8').then(JSON.parse).catch(()=>null)));
    const modelExport=existingReceipts.find(receipt=>receipt?.acceptedVersion.versionId===edited.acceptedVersionId&&receipt.files.ar?.status==='verified') || await exportAsset(edited);
    assert.equal(modelExport.files.ar?.status,'verified',JSON.stringify(modelExport.files.ar));
    assert.equal(modelExport.files.ar.placement.verifiedPlacement,true);
    assert.ok(modelExport.files.ar.bytes>0);
    if(process.argv[5]==='extras'){
      const pendingTexture=edited.versions.find(v=>v.recipe==='texture'&&!edited.decisions.some(d=>d.versionId===v.versionId));
      if(!pendingTexture){await selectAsset(model.assetId);await click('plant-run-texture');}
      const texture=await reviewCandidate(edited,'texture','reject','04-model-texture',Boolean(pendingTexture));
      assert.equal(texture.acceptedVersionId,edited.acceptedVersionId);
      await selectAsset(model.assetId);
      await click('plant-run-geometry');
      await waitText('plant-job-status','Candidate ready|Error|failed|cannot|could not|no safe|No measurable|No topology|no measurable|no verified|not support|No candidate',420000);
      const geometryStatus=await page.locator('#plant-job-status').innerText();
      if(/Candidate ready/.test(geometryStatus)) {
        await reviewCandidate(texture,'geometry','reject','05-model-geometry');
      } else {
        console.log('GEOMETRY SAFE HOLD',geometryStatus);
        assert.equal((await list()).find(a=>a.assetId===model.assetId).versions.length,texture.versions.length);
      }
      await selectAsset(fern.assetId);
      const originalCount=(await list()).find(a=>a.assetId===fern.assetId).versions.length;
      await click('plant-run-restore');
      await page.locator('#plant-cancel').waitFor();
      await click('plant-cancel');
      await waitText('plant-job-status','Job canceled');
      assert.equal((await list()).find(a=>a.assetId===fern.assetId).versions.length,originalCount);
      console.log('CANCEL PASS');
      await selectAsset(model.assetId);
      await click('plant-rollback');
      await waitText('plant-job-status','Original version restored');
      assert.equal((await list()).find(a=>a.assetId===model.assetId).acceptedVersionId,model.originalVersionId);
      console.log('ROLLBACK PASS');
    }
    console.log('WORKFLOW PASSED',root);
  } catch(error) {
    await saveShot('failure').catch(()=>{});
    console.error('WORKFLOW FAILED',error);
    process.exitCode=1;
  } finally { await app.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
