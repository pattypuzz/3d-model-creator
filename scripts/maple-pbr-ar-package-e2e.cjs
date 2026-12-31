/** Walk all Creator tabs, generate/review the stronger maple, and export through the real native path. */
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parseGlb } = require('../lib/plantEnhancement');
const [executable, output, shots] = process.argv.slice(2);
if (!executable || !output || !shots) throw new Error('Provide packaged executable, output and screenshot directories.');

(async () => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(output),'ui-workflow-maple-ar-'));
  for (const dir of ['userData','documents','exports','library']) await fs.mkdir(path.join(root,dir));
  await fs.mkdir(shots,{recursive:true});
  const app = await _electron.launch({executablePath:executable,args:[],env:{...process.env,NODE_ENV:'test',ISCAPE_PLANT_E2E_ROOT:root},timeout:60000});
  const result = {root,walkthrough:{},errors:[]};
  let page;
  try {
    page = await app.firstWindow();
    page.on('pageerror',error=>result.errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error'&&/Shader Error|VALIDATE_STATUS/.test(message.text()))result.errors.push(message.text());});
    const identity = await app.evaluate(({app,dialog},dir)=>{
      if(app.getPath('userData')!==dir+'/userData') throw new Error('QA profile isolation failed');
      dialog.showOpenDialog=async(_window,options)=>({canceled:false,filePaths:[dir+(options.title==='Choose where to save 3D models'?'/library':'/exports')]});
      return {packaged:app.isPackaged,package:app.getAppPath()};
    },root);
    assert.ok(identity.packaged); result.package=identity.package;
    const loc=id=>page.locator('#'+id);
    const mat=id=>loc('material-'+id);
    const tab=name=>page.locator(`[data-tab="${name}"]`).click();
    const wait=(id,pattern,timeout=60000)=>loc(id).filter({hasText:pattern}).waitFor({timeout});
    const shot=async name=>{await page.mouse.move(3,3);await page.screenshot({path:path.join(shots,name+'.png')});};
    async function walk(name,operation){
      try{await tab(name);await operation();result.walkthrough[name]='PASS';console.log('WALK PASS',name);}
      catch(error){result.walkthrough[name]=error.message;console.error('WALK FAIL',name,error.message);await shot(name+'-failure').catch(()=>{});}
    }
    await walk('generate',async()=>{
      await loc('panel-generate').waitFor();assert.equal(await loc('model option').count(),3);
      await loc('gen').click();await wait('log','Provide an image or a prompt first.');
      await loc('model').selectOption('rodin');await loc('prompt').fill('isolated QA prompt');await loc('prompt').clear();
      await loc('pickDir').click();await wait('outDir',root+'/library');await shot('generate');
    });
    await tab('catalog');
    async function search(query){await loc('catalog-search').fill(query);await page.getByRole('button',{name:'Find plant',exact:true}).click();await wait('catalog-status',/plant records|No plants found/,120000);await loc('catalog-results').getByText(query==='maple'?/japanese-laceleaf-maple ·/:/climbing-hydrangea ·/).first().waitFor();return loc('catalog-results').locator('.plant-record').count();}
    async function importOne(slug,id){
      await loc('catalog-results').locator('.plant-record').filter({has:page.getByText(new RegExp(`^${slug} ·`))}).getByRole('button',{name:'Select',exact:true}).click();
      for(const box of await loc('catalog-detail').locator('input[type=checkbox]').all())if(await box.isChecked())await box.uncheck();
      await page.locator(`input[value="${id}"]`).check();await page.getByRole('button',{name:'Import selected assets'}).click();await loc('plant-enhance').waitFor({timeout:120000});
      const asset=(await page.evaluate(()=>window.gen3d.plantList())).find(item=>item.catalogAssetId===id);assert.ok(asset);return asset;
    }
    assert.equal(await search('climbing hydrangea'),3);await shot('catalog');
    const cutout=await importOne('climbing-hydrangea','climbing-hydrangea:cutout:0');
    await tab('catalog');assert.ok(await search('maple')>=1);
    const maple=await importOne('japanese-laceleaf-maple','japanese-laceleaf-maple:model:1');
    assert.ok(maple.arReference);result.walkthrough.catalog='PASS';console.log('WALK PASS catalog',cutout.catalogAssetId,maple.catalogAssetId);
    const assetFile=(asset,version)=>path.join(root,'userData','plant-enhancement',asset.assetId,version.fileName);
    await fs.copyFile(assetFile(maple,maple.versions[0]),path.join(root,'library','maple-original.glb'));
    await walk('library',async()=>{
      await page.locator('.lib-item').filter({hasText:'maple-original.glb'}).click();await loc('stageEmpty').waitFor({state:'hidden'});await shot('library');
    });
    await walk('enhance',async()=>{
      await loc('plant-select').selectOption(cutout.assetId);await loc('plant-before').locator('img').waitFor();await page.waitForFunction(()=>document.querySelector('#plant-before img')?.naturalWidth>0);await shot('enhance-cutout');
      await loc('plant-select').selectOption(maple.assetId);await loc('plant-before').locator('canvas').waitFor();await wait('plant-evidence',/Original version verified/);await shot('enhance-model');
    });
    await tab('material');await mat('asset').selectOption(maple.assetId);await mat('index:enabled').waitFor({timeout:60000});
    await mat('generate-albedo').check();await mat('generate').click();await wait('material-map-status','Candidate created',90000);await wait('material-status','pbr-maps');
    const manifests=()=>page.evaluate(()=>window.gen3d.plantList());
    const manifest=(await manifests()).find(item=>item.assetId===maple.assetId),candidate=manifest.versions.at(-1);
    assert.equal(candidate.evidence.method,'V4 maple region-masked relief, pigment microcontrast and lighting-calibrated foliage roughness');
    assert.ok(candidate.evidence.maps.albedo&&candidate.evidence.maps.normal&&candidate.evidence.maps.roughness);
    assert.equal(candidate.evidence.profileEvidence.leaf.calibratedRoughnessChannelShift,43);
    assert.ok(Math.abs(candidate.evidence.profileEvidence.leaf.roughnessBaseline-.66)<.002);
    const original=await fs.readFile(assetFile(maple,maple.versions[0])),derived=await fs.readFile(assetFile(maple,candidate));
    const before=parseGlb(original),after=parseGlb(derived);assert.ok(after.remaining.subarray(8,before.remaining.length).equals(before.remaining.subarray(8)));
    for(const key of ['meshes','accessors','nodes','scenes'])assert.deepEqual(after.json[key],before.json[key]);
    assert.deepEqual(after.json.bufferViews.slice(0,before.json.bufferViews.length),before.json.bufferViews);
    await mat('preset').selectOption('daylight');await shot('material');await mat('season').selectOption('autumn');await mat('leaf-light').check();await shot('material-autumn');
    result.material=candidate;result.walkthrough.material='PASS';console.log('WALK PASS material',candidate.sha256);
    await walk('review',async()=>{
      const row=page.locator('.plant-review-row').filter({hasText:'japanese-laceleaf-maple:model:1'});await row.waitFor();await shot('review');
      await row.getByRole('button',{name:'Review before & after'}).click();await loc('plant-enhance').waitFor();await wait('plant-evidence',/Compared .*Inspect both views/);await shot('review-comparison');
    });
    await tab('material');await mat('asset').selectOption(maple.assetId);await mat('candidate').selectOption(candidate.versionId);await mat('approve:enabled').waitFor({timeout:60000});
    await mat('approve').click();await wait('material-review-status','Candidate approved');await mat('export:enabled').waitFor({timeout:60000});
    await mat('export').click();await wait('material-review-status',/Native USDZ verified|native USDZ held/,240000);
    assert.match(await mat('review-status').innerText(),/Native USDZ verified/);
    const exportName=(await fs.readdir(path.join(root,'exports'))).find(name=>name.startsWith('plant-japanese-laceleaf-maple-'));
    assert.ok(exportName);const exportRoot=path.join(root,'exports',exportName);const receipt=JSON.parse(await fs.readFile(path.join(exportRoot,'receipt.json'),'utf8'));
    assert.equal(receipt.acceptedVersion.sha256,candidate.sha256);assert.equal(receipt.files.ar.status,'verified');
    const materialAudit=receipt.files.ar.materialAudit;
    assert.equal(materialAudit.status,'verified-texture-bindings');
    assert.deepEqual(Object.keys(materialAudit.channels).sort(),['albedo','normal','opacity','roughness']);
    assert.ok(Object.values(materialAudit.channels).every(channel=>channel.encodedBytesIdentical));
    assert.equal(materialAudit.opticalAppearance,'unverified');
    assert.equal(receipt.files.ar.physicalDevicePlayback,'unverified');
    assert.equal(receipt.files.ar.placement.textureExportPolicy,'preserve-original-dimensions');
    console.log('NATIVE PBR AUDIT PASS',Object.keys(materialAudit.channels).join(','));
    const repair=receipt.files.ar.placement.nativeNormalRepair;
    assert.equal(repair.status,'verified-repaired');assert.equal(repair.repairedCorners,135);assert.equal(repair.textureBytesPreserved,true);
    result.exportRoot=exportRoot;result.export=receipt.files.ar;console.log('NATIVE EXPORT PASS',exportRoot,receipt.files.ar.placement.maximumBoundsErrorM);
    await shot('material-export');
    await walk('animation',async()=>{
      await loc('animation-asset').selectOption(maple.assetId);await loc('animation-mode').selectOption('wind');await loc('animation-duration').fill('2');
      await loc('animation-generate').click();await wait('animation-generation-status',/Candidate saved\.|Error invoking remote method|failed/i,180000);assert.match(await loc('animation-generation-status').innerText(),/Candidate saved\./);await loc('animation-preview').locator('canvas').waitFor();
      await loc('animation-scrub').evaluate(input=>{input.value='1';input.dispatchEvent(new Event('input',{bubbles:true}));});await loc('animation-approve:enabled').waitFor();await shot('animation');
      await loc('animation-approve').click();await loc('animation-glb:enabled').waitFor();await loc('animation-glb').click();await wait('animation-export-status','Exported GLB');
      assert.match(await loc('animation-usdz-status').innerText(),/Native USDZ: validated|Native USDZ: qa-verified/);
      await loc('animation-usdz:enabled').waitFor();await loc('animation-usdz').click();await wait('animation-export-status','Exported USDZ');
      console.log('ANIMATION GLB + USDZ EXPORT PASS');
      await loc('animation-mode').selectOption('flower');await loc('animation-generate').click();await wait('animation-generation-status','Flower animation requires the exact calibrated hydrangea source GLB.',60000);
      assert.equal(await loc('animation-generation-status').innerText(),'Flower animation requires the exact calibrated hydrangea source GLB.');
      await shot('animation-unsupported-mode');console.log('ANIMATION FRIENDLY UNSUPPORTED-MODE ERROR PASS');
    });
    await walk('growth',async()=>{
      await loc('growth-asset').selectOption(maple.assetId);await loc('growth-generate:enabled').waitFor({timeout:60000});
      await loc('growth-advanced').locator('summary').click();await loc('growth-capture-choose').waitFor();await loc('growth-advanced').locator('summary').click();
      await loc('growth-component').check();
      let growthStatus;
      for(let attempt=0;attempt<10;attempt++){
        await loc('growth-generate:enabled').click();
        await wait('growth-status',/Saved growth set|Error invoking remote method|failed/i,360000);
        growthStatus=await loc('growth-status').innerText();
        if(!/The Mac is busy/.test(growthStatus))break;
        console.log('RESOURCE GUARD RETRY maple',attempt+1);
        await new Promise(resolve=>setTimeout(resolve,5000));
      }
      assert.match(growthStatus,/Saved growth set/);
      await loc('growth-scale:enabled').waitFor({timeout:60000});
      const growth=(await page.evaluate(()=>window.gen3d.growthList())).find(job=>job.assetId===maple.assetId);
      assert.equal(growth.sourceSha256,candidate.sha256);assert.equal(growth.stages.length,7);
      for(const stage of growth.stages){
        assert.equal(stage.evidence.arStatus,'verified-structure-and-bounds');
        assert.equal(stage.evidence.componentMorphology.sourceApplicability,'verified direct PBR derivative');
        assert.equal(stage.evidence.componentMorphology.sourceCardComponents,2784);
      }
      const morphology=growth.stages.map(stage=>stage.evidence.componentMorphology);
      for(const [index,detail] of morphology.entries()) {
        assert.equal(detail.sourceStructuralComponents,767);
        assert.equal(detail.retainedStemSegments+detail.removedStemSegments,767);
        assert.equal(detail.newWoodCuts,0);
        assert.equal(detail.serializedGeometryTrianglesVerified,growth.stages[index].evidence.actual.triangles);
        assert.ok(detail.maxPredictedToSerializedTriangleCornerErrorM<=detail.serializedGeometryToleranceM);
        assert.ok(detail.maxLiveToSerializedTriangleCornerErrorM<=detail.serializedGeometryToleranceM);
        assert.equal(detail.retainedOrphanBranchComponents,0);
        if(index<morphology.length-1) {
          assert.equal(detail.retainedUnresolvedSourceWoodComponents,0);
          assert.equal(detail.retainedAmbiguousCardComponents,0);
          assert.equal(detail.finalBranchContactVerifiedCount,detail.retainedStemSegments-1);
          assert.ok(detail.maxSerializedBranchContactUpperBoundM<=detail.finalBranchContactToleranceM);
        }
        if(index)assert.ok(detail.retainedStemSegments>morphology[index-1].retainedStemSegments,'Expected distinct increasing rooted branch structure');
        assert.equal(growth.stages[index].evidence.actual.triangles,growth.stages[index].evidence.source.triangles-detail.removedStructuralTriangles-2*detail.removedCardComponents);
      }
      assert.ok(morphology[0].retainedStemSegments<767*.2,'Planting should have a substantially reduced woody scaffold');
      assert.equal(morphology.at(-1).retainedStemSegments,767);
      assert.ok(growth.stages[0].evidence.componentMorphology.removedCardComponents>0);
      assert.equal(growth.stages.at(-1).evidence.componentMorphology.removedCardComponents,0);
      await wait('growth-evidence','Target canopy density');await wait('growth-evidence','age-specific foliage counts are unmeasured');
      await loc('growth-timeline').getByRole('button',{name:/Year 5/}).click();await loc('growth-scale:enabled').waitFor();await loc('growth-scale').click();await loc('growth-scale:enabled').waitFor();await shot('growth');
      await loc('growth-approve:enabled').waitFor();await loc('growth-approve').click();await loc('growth-export:enabled').waitFor();await loc('growth-export').click();await wait('growth-export-status',/Exported to|Approved stage exported\./,120000);
      console.log('GROWTH 7 GLB + USDZ STAGES AND MASTER EXPORT PASS');
    });
    await walk('settings',async()=>{
      await loc('view-settings').waitFor();await loc('plant-engine-refresh').click();await wait('plant-engine-status',/Blender: installed|Blender: setup needed/);await shot('settings');console.log('ENGINE STATUS',await loc('plant-engine-status').innerText());
    });
    assert.deepEqual(result.errors,[]);
    assert.ok(Object.values(result.walkthrough).every(value=>value==='PASS'),JSON.stringify(result.walkthrough));
    console.log('COMPLETE PACKAGED WALK PASS',root);
  } finally {
    await fs.writeFile(path.join(root,'walkthrough.json'),JSON.stringify(result,null,2));
    await app.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
