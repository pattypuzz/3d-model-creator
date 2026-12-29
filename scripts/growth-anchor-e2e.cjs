/** Real catalog age-anchor workflow with owned unique young and mature white pine GLBs. */
const { _electron }=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const repo=path.resolve(__dirname,'..');
const [output,shots]=process.argv.slice(2);
if(!output||!shots)throw new Error('Provide isolated output and screenshot directories.');
(async()=>{
  await fs.mkdir(output,{recursive:true});
  await fs.mkdir(shots,{recursive:true});
  const root=await fs.mkdtemp(path.join(await fs.realpath(output),'ui-workflow-'));
  for(const entry of ['userData','documents','exports'])await fs.mkdir(path.join(root,entry));
  console.log('AGE ANCHOR QA ROOT',root);
  const app=await _electron.launch({executablePath:require('electron'),args:[repo],env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:45000});
  try{
    const page=await app.firstWindow();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const ids=['eastern-white-pine:model:1','eastern-white-pine:model:2','eastern-white-pine:model:3','eastern-white-pine:model:4'];
    const imported=await page.evaluate(ids=>window.gen3d.catalogImport('eastern-white-pine',ids),ids);
    assert.equal(imported.length,4);
    assert.ok(imported.every(result=>result.asset?.growth?.mature),JSON.stringify(imported));
    const assets=imported.map(item=>item.asset);
    const early=assets[0],late=assets[3];
    assert.notEqual(early.versions[0].sha256,late.versions[0].sha256);
    assert.equal(assets[1].versions[0].sha256,assets[2].versions[0].sha256);
    await assert.rejects(page.evaluate(([m,y])=>window.gen3d.growthGenerate(m,y),[assets[2].assetId,assets[1].assetId]),/duplicate model/);
    console.log('DUPLICATE SOURCE REJECTED');
    await page.locator('[data-tab="growth"]').click();
    await page.locator('#growth-asset').selectOption(late.assetId);
    await page.locator('#growth-young-source').selectOption(early.assetId);
    await page.locator('#growth-generate').click();
    const deadline=Date.now()+600000;
    while(Date.now()<deadline){
      const status=await page.locator('#growth-status').innerText();
      if (/Error invoking|Cannot|failed|busy|requires|invalid/i.test(status)&&!status.includes('Generating')) throw new Error(status);
      if(await page.locator('#growth-timeline button[data-available]').count())break;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    assert.ok(await page.locator('#growth-timeline button[data-available]').count(),'No growth stages generated');
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    const [job]=await page.evaluate(()=>window.gen3d.growthList());
    assert.equal(job.stages.length,7);
    for (const [i,stage] of job.stages.entries()){
      const chosen=i<3?early:late;
      assert.equal(stage.evidence.ageSource.catalogAssetId,chosen.catalogAssetId);
      assert.equal(stage.evidence.sourceSha256,chosen.versions[0].sha256);
      assert.equal(stage.evidence.arStatus,'verified-structure-and-bounds');
    }
    await page.screenshot({path:path.join(shots,'white-pine-young-source.png')});
    await page.locator('#growth-timeline button').filter({hasText:'Year 10'}).click();
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    await page.screenshot({path:path.join(shots,'white-pine-mature-source.png')});
    assert.equal(await page.locator('#growth-export').isDisabled(),true);
    await page.locator('#growth-approve').click();
    await page.locator('#growth-export:enabled').waitFor({timeout:30000});
    await app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root+'/exports']});},root);
    await page.locator('#growth-export').click();
    await page.getByText(/Exported to/).waitFor({timeout:30000});
    const [folder]=await fs.readdir(path.join(root,'exports'));
    const files=await fs.readdir(path.join(root,'exports',folder));
    assert.ok(files.includes('year10.glb')&&!files.includes('year10.usdz')&&files.includes('year10.png')&&files.includes('receipt.json'));
    const receipt=JSON.parse(await fs.readFile(path.join(root,'exports',folder,'receipt.json'),'utf8'));
    assert.equal(receipt.stage.evidence.ageSource.catalogAssetId,late.catalogAssetId);
    const current=await page.evaluate(()=>window.gen3d.plantList());
    for(const original of assets)assert.equal(current.find(item=>item.assetId===original.assetId).acceptedVersionId,original.acceptedVersionId);
    assert.deepEqual(errors,[]);
    console.log('AGE ANCHOR E2E PASS',JSON.stringify({root,files,stageSources:job.stages.map(s=>s.evidence.ageSource.role)}));
  }finally{await app.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
