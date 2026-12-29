/** Actual saved catalog iris comparison through the advanced Growth Studio UI. */
const {_electron}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const [out,shots,prior,photoFolder,fitFolder]=process.argv.slice(2);
if(!out||!shots||!prior||!photoFolder||!fitFolder)throw new Error('Provide fresh scratch output, screenshots, prior isolated iris QA profile, real photo directory, and prepared actual maple bundle.');
(async()=>{
  await fs.mkdir(out,{recursive:true});await fs.mkdir(shots,{recursive:true});
  const root=await fs.mkdtemp(path.join(await fs.realpath(out),'ui-workflow-'));
  for(const folder of ['userData','documents','exports'])await fs.mkdir(path.join(root,folder));
  if(!path.basename(await fs.realpath(prior)).startsWith('ui-workflow-'))throw new Error('Use an existing isolated QA profile.');
  for(const folder of ['plant-enhancement','plant-growth'])await fs.cp(path.join(prior,'userData',folder),path.join(root,'userData',folder),{recursive:true,errorOnExist:true,force:false});
  console.log('ADVANCED QA ROOT',root);
  const app=await _electron.launch({executablePath:require('electron'),args:[path.resolve(__dirname,'..')],env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:45000});
  try{
    const page=await app.firstWindow();const errors=[];page.on('pageerror',e=>errors.push(e.message));
    const seed=(await page.evaluate(()=>window.gen3d.growthList())).find(j=>j.stages.some(s=>s.evidence.componentMorphology?.growthScenario==='seed-grown-iris'));
    assert.ok(seed,'Prior real iris seed-grown set is required.');
    await page.locator('[data-tab="growth"]').click();
    await page.locator('#growth-asset').selectOption(seed.assetId);
    await page.locator('#growth-component').check();
    await page.locator('#growth-generate').click();
    const deadline=Date.now()+300000;let baseline;
    while(Date.now()<deadline){
      const state=await page.locator('#growth-status').innerText();
      if(/Error invoking|Cannot|failed|busy|requires|invalid/i.test(state)&&!state.includes('Generating'))throw new Error(state);
      baseline=(await page.evaluate(()=>window.gen3d.growthList())).find(j=>j.assetId===seed.assetId&&j.jobId!==seed.jobId);
      if(baseline?.stages.length===7)break;
      await new Promise(resolve=>setTimeout(resolve,700));
    }
    assert.equal(baseline?.stages.length,7);
    await page.locator('#growth-job').selectOption(seed.jobId);
    await page.locator('#growth-timeline button').filter({hasText:'Year 1'}).first().click();
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    await page.locator('#growth-advanced summary').click();
    await page.locator('#growth-metal-baseline').selectOption(baseline.jobId);
    await page.locator('#growth-metal-run').click();
    await page.getByText(/offline projection proxy/).waitFor({timeout:180000});
    const report=await page.locator('#growth-metal-results').innerText();
    assert.ok(report.includes('Triangles')&&report.includes('Projected fragments'),report);
    await page.locator('#growth-advanced').scrollIntoViewIfNeeded();
    await page.screenshot({path:path.join(shots,'metal-actual-iris.png'),fullPage:true});
    const capture=await page.evaluate(()=>window.gen3d.captureCapabilities());
    assert.ok(capture.supportedPlatform);
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},path.resolve(photoFolder));
    await page.locator('#growth-capture-choose').click();
    await page.getByText('72 photos selected.').waitFor({timeout:20000});
    assert.ok(await page.locator('#growth-capture-run').isDisabled());
    await page.locator('#growth-capture-rights').selectOption('authorized');
    await page.locator('#growth-capture-specimen').check();
    await page.locator('#growth-capture-notes').fill('IIT Ropar GroMo25, CC BY 4.0, same radish p5 at D30. Appearance only.');
    assert.ok(await page.locator('#growth-capture-run').isEnabled());
    await page.screenshot({path:path.join(shots,'capture-input-gate.png'),fullPage:true});
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},path.resolve(fitFolder));
    await page.locator('#growth-fit-choose').click();
    await page.getByText('Maple_Red_Maple_Tree.glb',{exact:true}).waitFor({timeout:20000});
    await page.locator('#growth-fit-rights').selectOption('public-domain');
    await page.locator('#growth-fit-notes').fill('USNA Brandywine poster, federal publication. Source generic red maple, exact cultivar and age unverified; visual reference only.');
    await page.locator('#growth-fit-run').click();
    await page.getByText(/Standalone fitted model saved/).waitFor({timeout:180000});
    await page.locator('#growth-fit-preview').waitFor({timeout:20000});
    const fitDeadline=Date.now()+20000;
    while(Date.now()<fitDeadline){if(await page.evaluate(()=>document.querySelector('#growth-fit-before').naturalWidth>0&&document.querySelector('#growth-fit-after').naturalWidth>0))break;await new Promise(resolve=>setTimeout(resolve,300));}
    assert.ok(await page.evaluate(()=>document.querySelector('#growth-fit-before').naturalWidth>0&&document.querySelector('#growth-fit-after').naturalWidth>0));
    await page.locator('#growth-fit-preview').scrollIntoViewIfNeeded();
    await page.screenshot({path:path.join(shots,'mlx-actual-maple-before-after.png'),fullPage:true});
    assert.deepEqual(errors,[]);
    console.log('ADVANCED E2E PASS',root,report);
  }finally{await app.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
