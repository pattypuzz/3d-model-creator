/** Actual exact-source component profile generation using two owned catalog specimens. */
const {_electron}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const [output,shots,cohort]=process.argv.slice(2);
if(!output||!shots)throw new Error('Provide isolated scratch and screenshot paths.');
(async()=>{
  await fs.mkdir(output,{recursive:true});await fs.mkdir(shots,{recursive:true});
  const root=await fs.mkdtemp(path.join(await fs.realpath(output),'ui-workflow-'));
  for(const name of ['userData','documents','exports'])await fs.mkdir(path.join(root,name));
  console.log('COMPONENT QA ROOT',root);
  const packaged=process.env.ISCAPE_GROWTH_TEST_EXECUTABLE;
  const app=await _electron.launch({executablePath:packaged||require('electron'),args:packaged?[]:[path.resolve(__dirname,'..')],env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:45000});
  try{
    if(packaged)assert.ok(await app.evaluate(({app})=>app.isPackaged),'Expected packaged build');
    const page=await app.firstWindow();
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    const first=[['wild-hydrangea','wild-hydrangea:model:1'],['flowerkisser-after-midnight-english-lavender','flowerkisser-after-midnight-english-lavender:model:2']];
    const extra=[['silver-bush-lupine','silver-bush-lupine:model:1'],['douglas-iris','douglas-iris:model:1'],['pineapple-guava','pineapple-guava:model:0']];
    const maple=['japanese-laceleaf-maple','japanese-laceleaf-maple:model:1'];
    const specimens=cohort==='expanded'?extra:cohort==='all'?[...first,...extra,maple]:cohort==='iris'?[extra[1]]:cohort==='maple'?[maple]:first;
    for(const [slug,id] of specimens){
      const imported=await page.evaluate(([slug,id])=>window.gen3d.catalogImport(slug,[id]),[slug,id]);
      assert.ok(imported[0].asset?.growth,JSON.stringify(imported));
      const asset=imported[0].asset;
      await page.locator('[data-tab="growth"]').click();
      await page.locator('#growth-refresh').click();
      await page.locator('#growth-asset').selectOption(asset.assetId);
      await page.locator('#growth-component').check();
      if(slug===maple[0]) assert.match(await page.locator('#growth-component-description').innerText(),/preserves source branches.*foliage density/);
      await page.locator('#growth-generate').click();
      const deadline=Date.now()+600000;
      let job;
      while(Date.now()<deadline){
        const state=await page.locator('#growth-status').innerText();
        if(/Error invoking|Cannot|failed|busy|requires|invalid/i.test(state)&&!state.includes('Generating'))throw new Error(state);
        job=(await page.evaluate(()=>window.gen3d.growthList())).find(item=>item.assetId===asset.assetId);
        if(job?.stages?.length===7)break;
        await new Promise(resolve=>setTimeout(resolve,500));
      }
      assert.equal(job?.stages.length,7);await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
      for(const stage of job.stages){
        assert.ok(stage.evidence.componentMorphology,JSON.stringify(stage));
        assert.equal(stage.evidence.componentMorphology.sourceSha256,asset.versions[0].sha256);
        assert.equal(stage.evidence.componentMorphology.candidateSha256,stage.evidence.candidateSha256);
        assert.equal(stage.evidence.arStatus,'verified-structure-and-bounds');
        assert.ok(stage.evidence.actual.triangles<=stage.evidence.source.triangles);
      }
      const early=job.stages[0].evidence;
      if (slug===maple[0]) {
        assert.ok(early.actual.triangles<early.source.triangles,'Sparse maple canopy did not reduce leaf geometry');
        for(const {evidence} of job.stages){
          const detail=evidence.componentMorphology;
          assert.equal(detail.sourceCardComponents,2784);
          assert.equal(detail.sourceStructuralComponents,detail.retainedStemSegments);
          assert.equal(detail.retainedCardComponents+detail.removedCardComponents,2784);
          assert.equal(evidence.actual.triangles,evidence.source.triangles-2*detail.removedCardComponents);
          assert.ok(detail.cardAttachmentCount>0);
        }
        assert.equal(job.stages.at(-1).evidence.componentMorphology.retainedCardComponents,2784);
        assert.ok(early.componentMorphology.morphologyStrength>job.stages.at(-1).evidence.componentMorphology.morphologyStrength);
      } else {
        assert.ok(early.actual.triangles<early.source.triangles,'Profile did not remove components');
      }
      if(['wild-hydrangea','douglas-iris','pineapple-guava'].includes(slug))assert.equal(early.componentMorphology.retainedInferredFlowerGroups,0);
      await page.screenshot({path:path.join(shots,slug+'-component-planting.png')});
      await page.locator('#growth-approve').click();
      await page.locator('#growth-export:enabled').waitFor({timeout:30000});
      await app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root+'/exports']});},root);
      await page.locator('#growth-export').click();
      await page.getByText(/Exported to/).waitFor({timeout:30000});
      console.log('PROFILE PASS',slug,early.actual.triangles,early.componentMorphology.retainedInferredFlowerGroups);
    }
    assert.deepEqual(errors,[]);
    console.log('COMPONENT E2E PASS',root);
  }finally{await app.close();}
})().catch(err=>{console.error(err);process.exitCode=1});
