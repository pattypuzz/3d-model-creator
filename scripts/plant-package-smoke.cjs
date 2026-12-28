/** Launch the packaged application in the isolated profile made by plant-workflow-e2e. */
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const [executable,profile,shot] = process.argv.slice(2);
if(!executable||!profile||!shot) throw new Error('Pass the packaged executable, existing isolated QA profile and screenshot path.');
(async()=>{
  const root=await fs.realpath(profile);
  assert.ok(path.basename(root).startsWith('ui-workflow-'));
  const app=await _electron.launch({executablePath:executable,args:[],env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:45000});
  try {
    const page=await app.firstWindow();
    page.on('pageerror',error=>console.error('RENDERER:',error.message));
    const identity=await app.evaluate(({app})=>({packaged:app.isPackaged,profile:app.getPath('userData'),package:app.getAppPath()}));
    assert.ok(identity.packaged);assert.equal(identity.profile,path.join(root,'userData'));
    console.log('PACKAGED',identity.package);
    const assets=await page.evaluate(()=>window.gen3d.plantList());
    const cutout=assets.find(a=>a.catalogAssetId==='birds-nest-fern:cutout:0');
    assert.ok(cutout);
    const model=assets.find(a=>a.catalogAssetId==='birds-nest-fern:model:2');
    assert.ok(model);
    const candidate=model.versions.find(v=>v.recipe==='material');assert.ok(candidate);
    await page.locator('[data-tab="enhance"]').click();
    await page.locator('#plant-select').selectOption(cutout.assetId);
    await page.locator('#plant-cutout-controls').waitFor({timeout:30000});
    assert.match(await page.locator('#plant-review-guidance').innerText(),/no visible soil or ground/);
    assert.match(await page.locator('#plant-run-restore').getAttribute('data-help'),/Regenerate candidate/);
    console.log('GROUND-FREE REVIEW GUIDANCE PASS');
    await page.locator('#plant-select').selectOption(model.assetId);
    await page.locator('#plant-version-select').selectOption(candidate.versionId);
    const deadline=Date.now()+60000;
    let visible=false;
    while(Date.now()<deadline){
      const state=await page.locator('#plant-evidence').innerText();
      if(state.includes('Saved decision')&&await page.locator('#plant-before canvas').count()===1&&await page.locator('#plant-after canvas').count()===1){visible=true;break;}
      if(state.includes('Preview unavailable'))throw new Error(state);
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    assert.ok(visible,'Packaged comparison did not render');
    await fs.mkdir(path.dirname(shot),{recursive:true});await page.screenshot({path:shot});
    await page.locator('[data-tab="settings"]').click();
    const engineStatus=await page.locator('#plant-engine-status').innerText();
    console.log('ENGINE STATUS',engineStatus);
    console.log('PACKAGED SMOKE PASSED');
  }finally{await app.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
