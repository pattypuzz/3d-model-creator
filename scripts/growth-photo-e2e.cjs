/** Exercise native reference attachment, real catalog iris stages, review and export. */
const {_electron}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const [output,shots,manifest,resume]=process.argv.slice(2);
if(!output||!shots||!manifest)throw new Error('Provide scratch output, screenshots, and actual local iris manifest.');
(async()=>{
  await fs.mkdir(output,{recursive:true});
  await fs.mkdir(shots,{recursive:true});
  const base=await fs.realpath(output);
  const root=resume?await fs.realpath(resume):await fs.mkdtemp(path.join(base,'ui-workflow-'));
  if(path.dirname(root)!==base||!path.basename(root).startsWith('ui-workflow-'))throw new Error('Invalid QA resume folder.');
  if(!resume)for(const name of ['userData','documents','exports'])await fs.mkdir(path.join(root,name));
  let packaged=process.env.ISCAPE_GROWTH_TEST_EXECUTABLE;
  if(packaged){
    packaged=await fs.realpath(packaged);
    const scratch=await fs.realpath(path.join(require('node:os').homedir(),'Developer','_out'));
    const bundle=path.dirname(path.dirname(path.dirname(packaged)));
    if(!bundle.startsWith(scratch+path.sep)||path.basename(bundle)!=='3D Model Creator.app'||
        packaged!==path.join(bundle,'Contents','MacOS','3D Model Creator')||
        !(await fs.stat(packaged)).isFile())throw new Error('Select the packaged executable in an isolated Developer/_out QA bundle.');
  }
  console.log('WORKFLOW ROOT',root);
  const app=await _electron.launch({executablePath:packaged||require('electron'),args:packaged?[]:[path.resolve(__dirname,'..')],env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:45000});
  try{
    if(packaged)assert.ok(await app.evaluate(({app})=>app.isPackaged),'Expected packaged build');
    const page=await app.firstWindow();
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    let asset;
    if(resume){asset=(await page.evaluate(()=>window.gen3d.plantList())).find(item=>item.catalogAssetId==='douglas-iris:model:1');}
    else{const [imported]=await page.evaluate(()=>window.gen3d.catalogImport('douglas-iris',['douglas-iris:model:1']));asset=imported.asset;}
    assert.ok(asset?.growth);
    await page.locator('[data-tab="growth"]').click();
    await page.locator('#growth-asset').selectOption(asset.assetId);
    if(!resume){
      await page.locator('#growth-component').check();
      await page.locator('#growth-seed').check();
      await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},path.resolve(manifest));
      await page.locator('#growth-photos-import').click();
      await page.getByText(/4 photos attached for the next growth set/).waitFor({timeout:20000});
      await page.locator('#growth-generate').click();
    }
    const deadline=Date.now()+300000;
    let job;
    while(Date.now()<deadline){
      const state=await page.locator('#growth-status').innerText();
      if(/Error invoking|Cannot|failed|requires|invalid/i.test(state)&&!state.includes('Generating'))throw new Error(state);
      job=(await page.evaluate(()=>window.gen3d.growthList())).find(item=>item.assetId===asset.assetId);
      if(job?.stages?.length===7)break;
      await new Promise(resolve=>setTimeout(resolve,750));
    }
    assert.equal(job?.stages.length,7);
    assert.equal(job.photoReferences.references.length,4);
    assert.ok(job.photoReferences.manifestSha256);
    for(const stage of job.stages){
      assert.equal(stage.evidence.componentMorphology.growthScenario,'seed-grown-iris');
      assert.equal(stage.evidence.arStatus,'verified-structure-and-bounds');
      assert.ok(stage.evidence.actual.triangles<=stage.evidence.source.triangles);
    }
    assert.equal(job.stages.find(s=>s.key==='year1').evidence.componentMorphology.retainedInferredFlowerGroups,0);
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    async function loadedPhoto(){
      const until=Date.now()+20000;
      while(Date.now()<until){
        if(await page.evaluate(()=>document.querySelector('#growth-photos-list img')?.naturalWidth>0))return;
        await new Promise(resolve=>setTimeout(resolve,300));
      }
      throw new Error('Reference image did not render.');
    }
    await loadedPhoto();
    assert.equal(await page.locator('#growth-photo-choice option').count(),4);
    await page.locator('#growth-photo-choice').selectOption({index:1});
    await loadedPhoto();
    await page.locator('#growth-timeline button').filter({hasText:'Year 1'}).first().click();
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    await page.screenshot({path:path.join(shots,'iris-year1-review.png'),fullPage:true});
    await page.locator('#growth-reject').click();
    await page.getByText('Rejected. Decision saved.').waitFor();
    assert.ok(await page.locator('#growth-export').isDisabled());
    await page.locator('#growth-timeline button').filter({hasText:'Year 3'}).click();
    await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
    assert.ok(await page.locator('#growth-approve').isDisabled());
    await page.locator('#growth-photo-compare').click();
    await page.locator('#growth-appearance-pass:enabled').waitFor({timeout:60000});
    await page.locator('#growth-appearance-pass').click();
    await page.locator('#growth-appearance-notes').fill('Isolated QA approval-path exercise only; botanical quality, age and catalog promotion remain unapproved.');
    await page.locator('#growth-appearance-save').click();
    await page.locator('#growth-appearance-status').getByText(/Appearance verdict saved/).waitFor({timeout:60000});
    await page.locator('#growth-approve').click();
    await page.locator('#growth-export:enabled').waitFor({timeout:30000});
    await app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root+'/exports']});},root);
    await page.locator('#growth-export').click();
    await page.getByText(/Exported to/).waitFor({timeout:30000});
    await page.screenshot({path:path.join(shots,'iris-year3-export.png'),fullPage:true});
    const updated=(await page.evaluate(()=>window.gen3d.growthList())).find(item=>item.jobId===job.jobId);
    assert.equal(updated.stages.find(s=>s.key==='year1').decision,'reject');
    const approved=updated.stages.find(s=>s.key==='year3');
    assert.equal(approved.decision,'approve');
    assert.equal(approved.decisionBinding.photoManifestSha256,updated.photoReferences.manifestSha256);
    assert.equal(approved.appearanceReview.decision,'pass');
    assert.equal(approved.decisionBinding.appearanceReviewSha256,approved.appearanceReviewSha256);
    const receiptPath=(await fs.readdir(path.join(root,'exports')))[0];
    const receipt=JSON.parse(await fs.readFile(path.join(root,'exports',receiptPath,'receipt.json'),'utf8'));
    assert.equal(receipt.photoReferences.manifestSha256,updated.photoReferences.manifestSha256);
    assert.deepEqual(errors,[]);
    if(packaged){
      const bundle=path.dirname(path.dirname(path.dirname(packaged)));
      execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',bundle],{stdio:'inherit'});
    }
    console.log('PHOTO E2E PASS',root,updated.jobId,approved.evidence.actual.triangles);
  }finally{await app.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
