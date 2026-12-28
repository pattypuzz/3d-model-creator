/** Confirm reopening a real saved growth set and both camera comparison modes. */
const {_electron}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const repo=path.resolve(__dirname,'..');
const [profile,shots]=process.argv.slice(2);
if(!profile||!shots)throw new Error('Provide isolated saved workflow profile and screenshots folder.');
(async()=>{
  const root=await fs.realpath(profile);
  assert.ok(path.basename(root).startsWith('ui-workflow-'));
  const app=await _electron.launch({executablePath:require('electron'),args:[repo],env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:45000});
  try{
    const page=await app.firstWindow();
    await page.locator('[data-tab="growth"]').click();
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    assert.equal(await page.locator('#growth-scale').getAttribute('aria-pressed'),'false');
    const jobs=await page.evaluate(()=>window.gen3d.growthList());
    assert.equal(jobs[0].stages.find(s=>s.key==='atPlanting').decision,'approve');
    assert.equal(jobs[0].stages.find(s=>s.key==='year5').decision,'reject');
    await page.locator('#plant-workspace').evaluate(el=>el.scrollTop=0);
    await page.screenshot({path:path.join(shots,'growth-detail-fit.png')});
    await page.locator('#growth-scale').click();
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    assert.equal(await page.locator('#growth-scale').getAttribute('aria-pressed'),'true');
    await page.screenshot({path:path.join(shots,'growth-same-scale.png')});
    await page.locator('#growth-timeline button').filter({hasText:'Year 5'}).click();
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    assert.equal(await page.locator('#growth-export').isDisabled(),true);
    console.log('GROWTH PREVIEW MODES PASS');
  }finally{await app.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
