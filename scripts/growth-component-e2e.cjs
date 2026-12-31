/** Actual exact-source component profile generation using two owned catalog specimens. */
const {_electron}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const path=require('node:path');
const [output,shots,cohort,photoManifest]=process.argv.slice(2);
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
    const siberian=['siberian-iris','siberian-iris:model:0'];
    const specimens=cohort==='expanded'?extra:cohort==='other-species'?[...first,...extra,siberian]:cohort==='all'?[...first,...extra,maple]:cohort==='iris'?[extra[1]]:['siberian','siberian-photo'].includes(cohort)?[siberian]:['maple','maple-ar','maple-visual','maple-lod'].includes(cohort)?[maple]:first;
    for(const [slug,id] of specimens){
      const imported=await page.evaluate(([slug,id])=>window.gen3d.catalogImport(slug,[id]),[slug,id]);
      assert.ok(imported[0].asset?.growth,JSON.stringify(imported));
      const asset=imported[0].asset;
      await page.locator('[data-tab="growth"]').click();
      await page.locator('#growth-refresh').click();
      await page.locator('#growth-asset').selectOption(asset.assetId);
      assert.ok(await page.locator('#growth-component').isChecked(),'Calibrated source should select structural growth by default');
      if(slug===maple[0]) assert.match(await page.locator('#growth-component-description').innerText(),/Develops inferred rooted branch groups/);
      if(slug===siberian[0]) assert.match(await page.locator('#growth-component-description').innerText(),/Develops an illustrative foliage-season clump/);
      if(cohort==='siberian-photo'){
        if(!photoManifest)throw new Error('Provide actual local photo manifest for appearance review.');
        await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},path.resolve(photoManifest));
        await page.locator('#growth-photos-import').click();
        await page.getByText(/photos attached for the next growth set/).waitFor({timeout:30000});
      }
      await page.locator('#growth-generate').click();
      const deadline=Date.now()+600000;
      let job;
      let busyRetries=0;
      while(Date.now()<deadline){
        const state=await page.locator('#growth-status').innerText();
        if(/The Mac is busy/.test(state) && busyRetries<10){
          busyRetries++;console.log('RESOURCE GUARD RETRY',slug,busyRetries);
          await new Promise(resolve=>setTimeout(resolve,5000));
          await page.locator('#growth-generate:enabled').click();
          continue;
        }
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
        assert.equal(stage.evidence.scientificAgeStatus,'unverified');
        assert.equal(typeof stage.evidence.matureEnvelopeRepeated,'boolean');
        assert.equal(stage.evidence.architectureComparison.scope,'all-earlier-stages-v1');
        assert.ok(['verified-repeat','not-proven-repeat'].includes(stage.evidence.architectureComparison.status));
        if (stage.ownerRepeatedGeometry?.length) {
          assert.ok(stage.ownerVisualHold);
          await assert.rejects(page.evaluate(({id,key})=>window.gen3d.growthReview(id,key,'approve'),{id:job.jobId,key:stage.key}),/held for visual review/);
        }
      }
      const early=job.stages[0].evidence;
      if (slug===maple[0]) {
        assert.ok(early.actual.triangles<early.source.triangles,'Sparse maple canopy did not reduce leaf geometry');
        for(const {evidence} of job.stages){
          const detail=evidence.componentMorphology;
          assert.equal(detail.sourceCardComponents,2784);
          assert.equal(detail.sourceStructuralComponents,detail.retainedStemSegments+detail.removedStemSegments);
          assert.equal(detail.retainedOrphanBranchComponents,0);
          assert.equal(detail.newWoodCuts,0);
          assert.equal(detail.serializedGeometryTrianglesVerified,evidence.actual.triangles);
          assert.ok(detail.maxPredictedToSerializedTriangleCornerErrorM<=detail.serializedGeometryToleranceM);
          if(evidence.key!=='mature' && detail.retainedStemSegments<767)assert.ok(detail.maxSerializedBranchContactUpperBoundM<=detail.finalBranchContactToleranceM);
          assert.equal(detail.retainedCardComponents+detail.removedCardComponents,2784);
          assert.equal(evidence.actual.triangles,evidence.source.triangles-detail.removedStructuralTriangles-2*detail.removedCardComponents);
          assert.ok(detail.cardAttachmentCount>0);
        }
        assert.equal(job.stages.at(-1).evidence.componentMorphology.retainedCardComponents,2784);
        const retained=job.stages.map(stage=>stage.evidence.componentMorphology.retainedStemSegments);
        assert.ok(retained[0]<767*.2 && retained.at(-1)===767);
        assert.ok(retained.every((count,index)=>!index||count>retained[index-1]));
        assert.ok(early.componentMorphology.morphologyStrength>job.stages.at(-1).evidence.componentMorphology.morphologyStrength);
      } else if(slug===siberian[0]){
        const details = job.stages.map(({evidence})=>evidence.componentMorphology);
        assert.ok(details[0].groundedIndependentLeafBlades<details.at(-1).groundedIndependentLeafBlades);
        assert.ok(details[0].illustrativeBasalClusterCount<details.at(-1).illustrativeBasalClusterCount);
        for(const [index,detail] of details.entries()){
          assert.equal(detail.groundedFanCount,detail.retainedFanCount);
          assert.equal(detail.originalGroundedFlowerStalks,0);
          assert.equal(detail.originalUpperGroupsUnmoved,0);
          assert.ok(detail.maxSerializedFanBaseGapBoundM<=5e-6);
          assert.equal(detail.serializedGeometryTrianglesVerified,job.stages[index].evidence.actual.triangles);
          if(index && index!==5)assert.ok(details[index-1].selectedFanIDs.every(id=>detail.selectedFanIDs.includes(id)),'Source leaf recruitment must be nested outside the alternate established example');
        }
        assert.equal(details[4].groundedIndependentLeafBlades,details[5].groundedIndependentLeafBlades);
        assert.notDeepEqual(details[4].selectedFanIDs,details[5].selectedFanIDs,'Established example should vary actual source leaf occupancy');
      } else if(slug==='douglas-iris'){
        const details=job.stages.map(({evidence})=>evidence.componentMorphology);
        assert.equal(details[0].illustrativeBasalClusterCount,1);
        assert.ok(details.at(-1).illustrativeBasalClusterCount>details[1].illustrativeBasalClusterCount);
        assert.equal(details[4].retainedSourceBasalIDs.length,details[5].retainedSourceBasalIDs.length);
        assert.notDeepEqual(details[4].retainedSourceBasalIDs,details[5].retainedSourceBasalIDs);
        for(const detail of details)assert.ok(detail.maxSerializedBasalContactBoundM<=detail.serializedBasalContactToleranceM);
      } else {
        assert.ok(early.actual.triangles<early.source.triangles,'Profile did not remove components');
      }
      if(['douglas-iris','pineapple-guava'].includes(slug))assert.equal(early.componentMorphology.retainedInferredFlowerGroups,0);
      if(['wild-hydrangea','flowerkisser-after-midnight-english-lavender','pineapple-guava','siberian-iris','douglas-iris','silver-bush-lupine'].includes(slug)){
        for(const {evidence} of job.stages){
          assert.equal(evidence.componentMorphology.seasonProfile,'vegetative');
          assert.equal(evidence.componentMorphology.retainedInferredFlowerGroups,0);
        }
        await page.locator('#growth-flowering-reference:enabled').click();
        await page.locator('#growth-reference-label').filter({hasText:'Original flowering source · age unverified'}).waitFor();
        await page.locator('#growth-mature-view canvas').waitFor();
        await page.screenshot({path:path.join(shots,slug+'-original-flowering-reference.png')});
        await page.locator('#growth-flowering-reference:enabled').click();
        await page.locator('#growth-reference-label').filter({hasText:'Mature reference'}).waitFor();
      }
      if(['wild-hydrangea','silver-bush-lupine'].includes(slug)){
        const established=job.stages.slice(-3).map(({evidence})=>evidence);
        for(const evidence of established.slice(0,2)){
          assert.equal(evidence.architectureComparison.status,'not-proven-repeat');
          assert.ok(evidence.componentMorphology.omittedEstablishedTerminalCohortIDs.length>0);
          assert.equal(evidence.componentMorphology.retainedOrphanStemSegments,0);
        }
        assert.notDeepEqual(established[0].componentMorphology.retainedSourceStemIDs,established[1].componentMorphology.retainedSourceStemIDs);
        assert.equal(established[2].componentMorphology.omittedEstablishedTerminalCohortIDs.length,0);
        assert.equal(established[2].target.heightFt,established[1].target.heightFt);
        assert.equal(established[2].target.spreadFt,established[1].target.spreadFt);
        // An established full crown can match an earlier example at another
        // catalog size. It is acceptable only with the existing scientific hold.
        assert.ok(job.stages.at(-1).ownerVisualHold||established[2].componentMorphology.visualHold);
      }
      if(slug==='pineapple-guava'){
        const clearStems=job.stages.slice(0,-1).map(({evidence})=>evidence.componentMorphology.clearStemArchitecture.illustrativeClearStemFactor);
        assert.ok(clearStems.every((factor,index)=>factor>0&&factor<1&&(!index||factor>clearStems[index-1])));
      }
      await page.screenshot({path:path.join(shots,slug+'-component-planting.png')});
      if(cohort==='other-species'||slug===maple[0]){
        const heldStages=job.stages.filter(item=>item.ownerVisualHold||item.evidence.componentMorphology.visualHold);
        if(['wild-hydrangea','flowerkisser-after-midnight-english-lavender','pineapple-guava','siberian-iris','douglas-iris','silver-bush-lupine',maple[0]].includes(slug))assert.equal(heldStages.length,7,'Held growth profiles must remain blocked at every stage');
        for(const item of heldStages){
          const name=item.key==='atPlanting'?'Planting':item.key==='mature'?'Mature':item.key.replace('year','Year ');
          await page.locator('#growth-timeline').getByRole('button',{name:new RegExp('^'+name+'(?:\\s|$)')}).click();
          await page.locator('#growth-evidence').filter({hasText:'Visual review hold'}).waitFor({timeout:30000});
          assert.ok(await page.locator('#growth-approve').isDisabled());
          await assert.rejects(page.evaluate(({id,key})=>window.gen3d.growthReview(id,key,'approve'),{id:job.jobId,key:item.key}),/held for visual review/);
          console.log('EXPECTED VISUAL HOLD',slug,item.key);
        }
        console.log('GENERATED ILLUSTRATIVE STAGE SET',slug,job.jobId);
        continue;
      }
      if(cohort==='siberian-photo'){
        assert.ok(job.photoReferences.references.length>=2);
        await page.locator('#growth-timeline').getByRole('button',{name:/Mature/}).click();
        await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
        await page.locator('#growth-photo-compare').click();
        for(const id of ['#growth-photo-model','#growth-photo-real']){await page.locator(id).waitFor({state:'visible',timeout:60000});assert.ok(await page.locator(id).evaluate(img=>img.decode().then(()=>img.naturalWidth>0)));}
        const imageHash=async id=>createHash('sha256').update(Buffer.from(await page.locator(id).evaluate(async img=>Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer()))))).digest('hex');
        const renderedSha=await imageHash('#growth-photo-model');
        const photoSha=await imageHash('#growth-photo-real');
        assert.equal(renderedSha,job.stages.at(-1).evidence.previewSha256);
        assert.equal(photoSha,await page.locator('#growth-photo-choice').inputValue());
        assert.ok(await page.locator('#growth-approve').isDisabled());
        await assert.rejects(page.evaluate(id=>window.gen3d.growthReview(id,'mature','approve'),job.jobId),/appearance|held for visual review/i);
        await page.locator('#growth-stage-view').scrollIntoViewIfNeeded();
        await page.screenshot({path:path.join(shots,slug+'-real-photo-comparison.png')});
        await page.locator('#growth-scale').click();
        await page.locator('#growth-appearance-work').click();
        await page.locator('#growth-appearance-notes').fill('Owner rejected visual quality. Real clump has arched layered foliage and irregular flower stalks; this model remains too uniform with unnatural basal gaps. Species context only; cultivar and age unverified.');
        await page.locator('#growth-appearance-save').click();
        await page.locator('#growth-appearance-status').getByText(/Appearance verdict saved/).waitFor({timeout:60000});
        const updated=(await page.evaluate(()=>window.gen3d.growthList())).find(item=>item.jobId===job.jobId);
        const reviewed=updated.stages.find(item=>item.key==='mature');
        assert.equal(reviewed.appearanceReview.decision,'needs-work');
        assert.equal(reviewed.appearanceReview.binding.ageVerifiedByVerdict,false);
        assert.equal(reviewed.appearanceReview.binding.taxonScope,'species-context-only');
        assert.equal(reviewed.appearanceReview.binding.candidateSha256,reviewed.evidence.candidateSha256);
        assert.equal(reviewed.appearanceReview.binding.previewSha256,renderedSha);
        assert.equal(reviewed.appearanceReview.binding.photoSha256,photoSha);
        assert.ok(await page.locator('#growth-approve').isDisabled());
        assert.ok(await page.locator('#growth-export').isDisabled());
        await assert.rejects(page.evaluate(id=>window.gen3d.growthReview(id,'mature','approve'),job.jobId),/appearance|held for visual review/i);
        assert.equal(reviewed.decision,null);
        await page.screenshot({path:path.join(shots,slug+'-real-photo-needs-work.png')});
        await page.locator('#growth-reject').click();
        await page.getByText('Rejected. Decision saved.').waitFor({timeout:60000});
        assert.ok(await page.locator('#growth-export').isDisabled());
        console.log('REAL PHOTO APPEARANCE REVIEW PASS: recorded owner-rejected appearance as needs-work',updated.jobId);
        continue;
      }
      await page.locator('#growth-approve').click();
      await page.locator('#growth-export:enabled').waitFor({timeout:30000});
      await app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root+'/exports']});},root);
      await page.locator('#growth-export').click();
      await page.getByText(/Exported to/).waitFor({timeout:30000});
      if(cohort==='maple-ar'){
        const list=()=>page.evaluate(({jobId,key})=>window.gen3d.growthArList(jobId,key),{jobId:job.jobId,key:'atPlanting'});
        const primary=page.locator('#growth-ar-primary');
        await primary.waitFor({state:'visible'});
        await primary.click();
        await page.getByRole('heading',{name:'AR version ready for review'}).waitFor({timeout:180000});
        const firstDerivative=(await list())[0];
        assert.equal(firstDerivative.masterSha256,early.candidateSha256);
        assert.equal(firstDerivative.decision,null);
        assert.equal(firstDerivative.evidence.actual.triangles,early.actual.triangles);
        assert.equal(firstDerivative.evidence.alphaTextureChannelsVerified,true);
        await page.locator('#growth-ar-compare').click();
        await page.locator('#growth-ar-render-image').waitFor({state:'visible',timeout:60000});
        assert.equal(await page.locator('#growth-ar-master-image').evaluate(img=>img.decode().then(()=>img.naturalWidth>0)),true);
        assert.equal(await page.locator('#growth-ar-render-image').evaluate(img=>img.decode().then(()=>img.naturalWidth>0)),true);
        await page.screenshot({path:path.join(shots,slug+'-ar-comparison.png')});
        await page.locator('#growth-ar-keep').click();
        await page.getByRole('heading',{name:'High-detail master approved'}).waitFor({timeout:60000});
        assert.equal((await list()).find(item=>item.derivativeId===firstDerivative.derivativeId).decision,'reject');
        await primary.click();
        await page.getByRole('heading',{name:'AR version ready for review'}).waitFor({timeout:180000});
        assert.equal(await primary.isDisabled(),true);
        await page.locator('#growth-ar-compare').click();
        await page.locator('#growth-ar-render-image').waitFor({state:'visible',timeout:60000});
        assert.equal(await page.locator('#growth-ar-master-image').evaluate(img=>img.decode().then(()=>img.naturalWidth>0)),true);
        await primary.click();
        await page.getByRole('heading',{name:'AR version approved'}).waitFor({timeout:60000});
        const approvedDerivative=(await list()).find(item=>item.decision==='approve');
        assert.ok(approvedDerivative);
        assert.equal(approvedDerivative.masterSha256,early.candidateSha256);
        assert.notEqual(approvedDerivative.derivativeId,firstDerivative.derivativeId);
        await primary.click();
        await page.locator('#growth-ar-status').getByText(/Exported to/).waitFor({timeout:60000});
        const files=await fs.readdir(path.join(root,'exports'));
        const masterFolder=files.find(name=>!name.includes('ar-'));
        assert.ok(masterFolder);
        assert.equal((await fs.readdir(path.join(root,'exports',masterFolder))).some(name=>name.endsWith('.usdz')),false);
        const exported=files.find(name=>name.includes(approvedDerivative.derivativeId));
        assert.ok(exported);
        const receipt=JSON.parse(await fs.readFile(path.join(root,'exports',exported,'receipt.json'),'utf8'));
        assert.equal(receipt.derivative.decision,'approve');
        assert.equal(receipt.derivative.masterSha256,early.candidateSha256);
        await page.screenshot({path:path.join(shots,slug+'-ar-approved.png')});
        console.log('AR DERIVATIVE PASS',approvedDerivative.derivativeId);
      }
      if(cohort==='maple-visual'){
        const list=()=>page.evaluate(({jobId,key})=>window.gen3d.growthVisualList(jobId,key),{jobId:job.jobId,key:'atPlanting'});
        await page.locator('#growth-visual-version summary').click();
        const primary=page.locator('#growth-visual-primary');
        await primary.click();
        await page.getByRole('button',{name:'Review cutouts',exact:true}).waitFor({timeout:180000});
        const generated=(await list())[0];
        assert.equal(generated.masterSha256,early.candidateSha256);
        assert.deepEqual(generated.decisions,{cutouts:null,billboard:null});
        const loadPair=async(index)=>{
          if(index!==0)await page.locator('#growth-visual-view').selectOption(String(index));
          await page.locator('#growth-visual-left').waitFor({state:'visible',timeout:60000});
          for(const id of ['#growth-visual-left','#growth-visual-right'])assert.equal(await page.locator(id).evaluate(img=>img.decode().then(()=>img.naturalWidth>0)),true);
          await page.locator('#growth-visual-status').getByText(new RegExp((index+1)+' of')).waitFor({timeout:60000});
        };
        await primary.click();await loadPair(0);await loadPair(1);
        await page.screenshot({path:path.join(shots,slug+'-cutout-review.png')});
        await page.getByRole('button',{name:'Approve cutouts',exact:true}).click();
        await page.getByRole('button',{name:'Export cutouts',exact:true}).click();
        await page.locator('#growth-visual-status').getByText(/Exported to/).waitFor({timeout:60000});
        await page.locator('#growth-visual-return').click();
        await page.locator('#growth-visual-kind').selectOption('billboard');
        await page.getByRole('button',{name:'Review billboard',exact:true}).click();
        await loadPair(0);await loadPair(1);await loadPair(2);
        await page.screenshot({path:path.join(shots,slug+'-billboard-review.png')});
        await page.locator('#growth-visual-keep').click();
        await page.getByRole('button',{name:'Review billboard',exact:true}).waitFor({timeout:60000});
        const rejected=(await list())[0];
        assert.deepEqual(rejected.decisions,{cutouts:'approve',billboard:'reject'});
        await page.getByRole('button',{name:'Review billboard',exact:true}).click();
        await loadPair(0);await loadPair(1);await loadPair(2);
        await page.getByRole('button',{name:'Approve billboard',exact:true}).click();
        await page.getByRole('button',{name:'Export billboard',exact:true}).click();
        await page.locator('#growth-visual-status').getByText(/Exported to/).waitFor({timeout:60000});
        const record=(await list())[0];
        assert.deepEqual(record.decisions,{cutouts:'approve',billboard:'approve'});
        const dirs=await fs.readdir(path.join(root,'exports'));
        const cutouts=dirs.find(name=>name.includes(record.derivativeId+'-cutouts-'));
        const billboard=dirs.find(name=>name.includes(record.derivativeId+'-billboard-'));
        assert.ok(cutouts&&billboard);
        const cutoutFiles=await fs.readdir(path.join(root,'exports',cutouts));
        assert.deepEqual(cutoutFiles.filter(name=>name.endsWith('.png')).sort(),['view-000.png','view-090.png','view-180.png','view-270.png']);
        assert.ok((await fs.readdir(path.join(root,'exports',billboard))).includes('crossed-billboard.usdz'));
        console.log('VISUAL DERIVATIVE PASS',record.derivativeId);
      }
      if(cohort==='maple-lod'){
        const recipe='growth-lod-maple-moderate-v1',compatibility='growth-ar-compatibility-v1';
        const mature=job.stages.at(-1).evidence;
        const list=()=>page.evaluate(jobId=>window.gen3d.growthArList(jobId,'mature'),job.jobId);
        await page.locator('#growth-timeline').getByRole('button',{name:/Mature/}).click();
        await page.locator('#growth-scale:enabled').waitFor({timeout:60000});
        await page.locator('#growth-approve').click();
        const picker=page.locator('#growth-ar-recipe'),primary=page.locator('#growth-ar-primary');
        await picker.waitFor({state:'visible',timeout:60000});
        assert.equal(await picker.inputValue(),compatibility);
        await picker.selectOption(recipe);
        await page.getByRole('button',{name:'Create LOD',exact:true}).click();
        await page.getByRole('heading',{name:'LOD ready for review'}).waitFor({timeout:180000});
        const record=(await list()).find(item=>item.recipe===recipe);
        assert.equal(record.masterSha256,mature.candidateSha256);
        assert.notEqual(record.evidence.candidateSha256,mature.candidateSha256);
        assert.ok(record.evidence.actual.triangles<mature.actual.triangles);
        assert.ok(record.evidence.minimumSilhouetteIoU>=.90);
        assert.equal(await primary.isDisabled(),true);
        await page.locator('#growth-ar-compare').click();
        const angles=['0','90','180','270','native'];
        for(const [index,angle] of angles.entries()){
          if(index>0)await page.locator('#growth-ar-view').selectOption(angle);
          await page.locator('#growth-ar-status').getByText(new RegExp((index+1)+' of 5')).waitFor({timeout:60000});
          for(const id of ['#growth-ar-master-image','#growth-ar-render-image'])assert.ok(await page.locator(id).evaluate(img=>img.decode().then(()=>img.naturalWidth>0)));
          if(index===0){
            await page.locator('#growth-scale').click();
            assert.ok(await page.locator('#growth-stage-view').evaluate(node=>node.classList.contains('light')));
            await page.screenshot({path:path.join(shots,slug+'-lod-light-comparison.png')});
            await page.locator('#growth-scale').click();
          }
        }
        await page.getByRole('button',{name:'Approve LOD',exact:true}).click();
        await page.getByRole('button',{name:'Export LOD',exact:true}).click();
        await page.locator('#growth-ar-status').getByText(/Exported to/).waitFor({timeout:60000});
        const exportFolders=await fs.readdir(path.join(root,'exports'));
        const exported=exportFolders.find(name=>name.includes(record.derivativeId));
        assert.ok(exported);
        const receipt=JSON.parse(await fs.readFile(path.join(root,'exports',exported,'receipt.json'),'utf8'));
        assert.equal(receipt.derivative.decision,'approve');
        for(const directory of ['master-views','candidate-views'])assert.equal((await fs.readdir(path.join(root,'exports',exported,directory))).length,4);
        assert.ok((await fs.readdir(path.join(root,'exports',exported))).includes('mature.glb'));
        assert.ok((await fs.readdir(path.join(root,'exports',exported))).includes('master-native-preview.png'));
        assert.ok(receipt.derivative.decisionBinding.masterNativePreviewSha256);
        await picker.selectOption(compatibility);
        await page.getByRole('button',{name:'Create AR version',exact:true}).click();
        await page.getByRole('heading',{name:'AR version ready for review'}).waitFor({timeout:180000});
        await page.locator('#growth-ar-compare').click();
        await page.locator('#growth-ar-render-image').waitFor({state:'visible',timeout:60000});
        await page.getByRole('button',{name:'Approve AR version',exact:true}).click();
        await page.getByRole('heading',{name:'AR version approved'}).waitFor({timeout:60000});
        assert.equal((await list()).filter(item=>item.decision==='approve').length,2);
        await picker.selectOption(recipe);
        await page.getByRole('button',{name:'Export LOD',exact:true}).waitFor({timeout:60000});
        console.log('LOD DERIVATIVE PASS',record.derivativeId);
      }
      console.log('PROFILE PASS',slug,early.actual.triangles,early.componentMorphology.retainedInferredFlowerGroups);
    }
    assert.deepEqual(errors,[]);
    console.log('COMPONENT E2E PASS',root);
  }finally{await app.close();}
})().catch(err=>{console.error(err);process.exitCode=1});
