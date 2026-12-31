import * as THREE from 'three';
import { showIdentityReview } from './asset-identity.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const $ = id => document.getElementById(id);
function element(tag, text, className) { const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(className)n.className=className;return n; }
function action(text, fn, help) { const b=element('button',text,'ghost');b.type='button';if(help)b.dataset.help=help;b.addEventListener('click',fn);return b; }
function labelVersion(version) {return version.recipe==='original'?'Original':`${version.recipe==='create-cutout'?'New plant cutout':version.recipe==='base-cleanup'?'Base cleanup':version.recipe} · ${new Date(version.createdAt).toLocaleTimeString()}`;}
function buffer(bytes) { const v=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);return v.buffer.slice(v.byteOffset,v.byteOffset+v.byteLength); }
function glbJson(bytes) {const view=new DataView(buffer(bytes));const len=view.getUint32(12,true);return JSON.parse(new TextDecoder().decode(new Uint8Array(view.buffer,20,len)));}
const loader=new GLTFLoader();loader.setMeshoptDecoder(MeshoptDecoder);
const draco=new DRACOLoader();draco.setDecoderPath(new URL('../node_modules/three/examples/jsm/libs/draco/gltf/', import.meta.url).href);loader.setDRACOLoader(draco);
export const parse=bytes=>new Promise((resolve,reject)=>loader.parse(buffer(bytes),'',resolve,reject));

export function disposeObject(root){root?.traverse(n=>{if(!n.isMesh)return;n.geometry?.dispose();for(const m of Array.isArray(n.material)?n.material:[n.material]){if(!m)continue;for(const v of Object.values(m))if(v?.isTexture)v.dispose();m.dispose();}});}
export function pairedModelPane(host,model,center,span,light){
  const scene=new THREE.Scene();scene.background=new THREE.Color(light?0xe8ebee:0x15191e);model.position.sub(center);scene.add(model);
  const hemi=new THREE.HemisphereLight(0xffffff,0x68717a,1.7);scene.add(hemi);const sun=new THREE.DirectionalLight(0xffffff,2.0);sun.position.set(span*2,span*4,span*3);scene.add(sun);
  const renderer=new THREE.WebGLRenderer({antialias:true});renderer.setPixelRatio(Math.min(window.devicePixelRatio,2));renderer.outputColorSpace=THREE.SRGBColorSpace;host.appendChild(renderer.domElement);
  const camera=new THREE.PerspectiveCamera(36,1,Math.max(span/1000,0.001),Math.max(span*30,100));camera.position.set(span*1.05,span*.48,span*1.75);const controls=new OrbitControls(camera,renderer.domElement);controls.target.set(0,0,0);controls.update();
  const draw=()=>renderer.render(scene,camera);const resize=()=>{const w=host.clientWidth,h=host.clientHeight;if(!w||!h)return;renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();draw();};const observer=new ResizeObserver(resize);observer.observe(host);controls.addEventListener('change',draw);resize();
  return {camera,controls,draw,scene,dispose(){observer.disconnect();controls.dispose();disposeObject(model);renderer.dispose();renderer.forceContextLoss();renderer.domElement.remove();}};
}

export function createPlantController(api, navigate){
  let assets=[],selected=null,versionId=null,choice=null,fromQueue=false,light=false,previews=[],urls=[],epoch=0,pageToken=null,plants=[],busy=false;
  let activePage=null, activeJob=null, savingDecision=false, exporting=false, detailAvailable=false;
  let comparedAssetId=null, comparedVersionId=null, savedChoice=null;
  let baseNeedsConfirmation=false, baseReady=false, baseCandidateEligible=false;
  const baseViews=new Set();
  let catalogQuery = "", catalogRequest = 0;
  const status=(id,message)=>{$(id).textContent=message;};

  function clearPreview(){
    epoch++;
    for(const pane of previews)pane.dispose();
    previews=[];
    for(const url of urls)URL.revokeObjectURL(url);
    urls=[];
    $('plant-before').replaceChildren();
    $('plant-after').replaceChildren();
  }

  function setChoices(){
    for(const [id,value] of [['plant-keep','reject'],['plant-accept','accept']]){
      $(id).classList.toggle('selected',(choice||savedChoice)===value);
      $(id).setAttribute('aria-pressed',String((choice||savedChoice)===value));
    }
    $('plant-save-decision').disabled=!choice||savingDecision||(choice==='accept'&&baseNeedsConfirmation&&!baseApprovalReady());
  }

  function baseApprovalReady(){return baseReady&&baseViews.size===2&&$('plant-base-confirm').checked;}

  function recordBaseView(){
    if(activePage!=='enhance'||!baseNeedsConfirmation||!baseReady)return;
    baseViews.add(light?'light':'graphite');
    const complete=baseViews.size===2;
    $('plant-base-confirm').disabled=!complete;
    status('plant-base-status',complete?'Inspect the crown, roots and ground. The color screen cannot certify a clean base.':`Inspect the crown, roots and ground on the ${light?'graphite':'light'} background to continue.`);
    $('plant-accept').disabled=!baseCandidateEligible||!baseApprovalReady();
    setChoices();
  }

  function updateAccepted(){
    const accepted=selected?.versions.find(v=>v.versionId===selected.acceptedVersionId);
    const generatedRaw=selected?.generatedCutout&&accepted?.versionId===selected.originalVersionId;
    const needsBase=baseReviewRequired(selected,accepted);
    const reviewed=accepted&&!generatedRaw&&selected.decisions.some(d=>d.acceptedVersionId===accepted.versionId)&&(!needsBase||baseConfirmed(selected,accepted));
    status('plant-accepted-label',generatedRaw?'Generated source — review transparent cutout before export.':accepted?`${labelVersion(accepted)}${reviewed?' · accepted after review':needsBase?' · inspect both backgrounds before export':''}`:'No accepted candidate.');
    $('plant-cutout-export-options').hidden=selected?.kind!=='cutout';
    $('plant-export').disabled=!reviewed||exporting||typeof api.plantExport!=='function';
    $('plant-open-editor').hidden=!(selected?.kind==='model3d'&&accepted?.fileName.endsWith('.glb'));
  }

  function setJobControls(){
    for(const id of ['plant-run-material','plant-run-restore','plant-run-upscale','plant-run-regenerate','plant-run-texture','plant-run-geometry'])$(id).disabled=busy;
    $('plant-run-detail').disabled=busy||!detailAvailable;
    const candidate=selected?.versions.find(v=>v.versionId===versionId);
    if(candidate&&selected.kind==='cutout'&&baseReviewRequired(selected,candidate)&&!baseConfirmed(selected,candidate)){
      for(const id of ['plant-run-restore','plant-run-upscale','plant-run-detail'])if($(id))$(id).disabled=true;
    }
    $('plant-cancel').hidden=!activeJob||typeof api.plantCancel!=='function';
    $('plant-cancel').disabled=Boolean(activeJob?.canceling);
  }

  function applyBackground(){
    for(const id of ['plant-before','plant-after'])$(id).classList.toggle('light',light);
    for(const pane of previews){pane.scene.background.set(light?0xe8ebee:0x15191e);pane.draw();}
  }

  function setZoom(){
    const scale=Number($('plant-zoom').value)/100;
    for(const id of ['plant-before','plant-after']){
      const im=$(id).querySelector('img');
      if(im)im.style.transform=`scale(${scale})`;
    }
  }

  function baseReviewRequired(asset,version){
    if(!asset||!version)return false;
    if(asset.generatedCutout)return true;
    const visited=new Set();let current=version;
    while(current&&!visited.has(current.versionId)){
      if(['create-cutout','regenerate','base-cleanup'].includes(current.recipe))return true;
      if(!current.parentVersionId)return false;
      visited.add(current.versionId);
      const parent=asset.versions.find(v=>v.versionId===current.parentVersionId);
      if(!parent||parent.sha256!==current.parentSha256)return true;
      current=parent;
    }
    return true;
  }
  function baseConfirmed(asset,version){return Boolean(version&&asset.decisions.some(d=>d.versionId===version.versionId&&d.action==='accept'&&d.baseReview?.sourceSha256===version.sha256&&d.baseReview.status==='needs-human-review'&&d.plantOnlyBaseConfirmed&&Array.isArray(d.baseReview.reviewedBackgrounds)&&d.baseReview.reviewedBackgrounds.length===2&&d.baseReview.reviewedBackgrounds.includes('graphite')&&d.baseReview.reviewedBackgrounds.includes('light')));}
  function mime(file){return file.endsWith('.png')?'image/png':file.endsWith('.webp')?'image/webp':'image/jpeg';}
  async function image(host,value,label){
    const url=URL.createObjectURL(new Blob([buffer(value.bytes)],{type:mime(value.version.fileName)}));
    urls.push(url);
    const im=element('img');im.alt=label;im.src=url;host.appendChild(im);
    await im.decode();
    if(!im.naturalWidth||!im.naturalHeight)throw new Error('Image could not be decoded.');
  }

  function syncModels(){
    let syncing=false;
    for(const [index,pane] of previews.entries())pane.controls.addEventListener('change',()=>{
      if(syncing)return;
      syncing=true;
      try{
        const peer=previews[1-index];
        if(peer){
          peer.camera.position.copy(pane.camera.position);
          peer.camera.zoom=pane.camera.zoom;
          peer.camera.updateProjectionMatrix();
          peer.controls.target.copy(pane.controls.target);
          peer.controls.update();peer.draw();
        }
      }finally{syncing=false;}
    });
  }

  async function compare(){
    if(!busy&&(comparedAssetId!==selected?.assetId||comparedVersionId!==versionId))status('plant-job-status','');
    comparedAssetId=selected?.assetId??null;
    comparedVersionId=versionId;
    clearPreview();
    showIdentityReview($('plant-identity-review'),selected);
    choice=null;savedChoice=null;setChoices();
    const current=epoch;
    status('plant-review-guidance','Compare the exact parent and candidate before saving the local decision.');
    $('plant-accept').dataset.help='Select this candidate as the new local version.';
    $('plant-cutout-controls').hidden=true;
    $('plant-base-controls').hidden=true;$('plant-base-confirm-label').hidden=true;$('plant-base-confirm').checked=false;$('plant-base-confirm').disabled=true;
    baseNeedsConfirmation=false;baseReady=false;baseCandidateEligible=false;
    baseViews.clear();
    $('plant-material-controls').hidden=true;
    $('plant-zoom-label').hidden=true;
    $('plant-reset-view').hidden=true;
    $('plant-zoom').value='100';
    for(const id of ['plant-keep','plant-accept','plant-rollback'])$(id).disabled=true;
    status('plant-export-status','');
    updateAccepted();setJobControls();
    if(!selected||selected.unavailable){
      status('plant-identity','Choose a local or catalog asset.');
      status('plant-before-label','Before');status('plant-after-label','After');
      status('plant-evidence','Import an asset to begin.');return;
    }
    const asset=selected;
    if(asset.kind==='cutout'){
      status('plant-review-guidance',asset.generatedCutout?'Verify species or cultivar against real photographs, then check transparent edges and a natural base without visible soil or ground.':'Check the edges and base. Approve only plants with no visible soil or ground.');
      $('plant-accept').dataset.help='Use this cutout only if the full plant has a clean natural base, with no soil patch, disc, ground or cast shadow.';
    }
    $('plant-operation-title').hidden=fromQueue;
    const candidate=asset.versions.find(v=>v.versionId===versionId);
    if(!candidate){status('plant-evidence','The selected version is unavailable.');return;}
    const parent=candidate.parentVersionId?asset.versions.find(v=>v.versionId===candidate.parentVersionId):candidate;
    if(!parent){status('plant-evidence','The exact parent version is unavailable.');return;}
    const isCandidate=candidate.versionId!==parent.versionId;
    const baseline=candidate.recipe==='detail'&&asset.versions.find(v=>v.versionId===candidate.evidence?.comparisonBaselineVersionId&&
      v.recipe==='upscale'&&v.parentVersionId===parent.versionId&&v.parentSha256===parent.sha256&&v.sha256===candidate.evidence?.baselineSha256);
    if (candidate.recipe==='detail'&&candidate.evidence?.baselineSha256&&!baseline) {
      status('plant-evidence','The same-resolution reference could not be verified. Recreate the detail candidate before reviewing it.');
      return;
    }
    const beforeVersion=baseline||parent;
    const savedDecision=asset.decisions.findLast(d=>d.versionId===candidate.versionId&&d.action!=='rollback');
    const needsBase=isCandidate&&baseReviewRequired(asset,candidate);
    const needsNewAcceptance=savedDecision?.action==='accept'&&(candidate.versionId!==asset.acceptedVersionId||(needsBase&&!baseConfirmed(asset,candidate)));
    const decision=needsNewAcceptance?null:savedDecision;
    status('plant-identity',`${asset.plantName||asset.name}${asset.generatedCutout&&asset.botanicalName?' · '+asset.botanicalName:''}${asset.catalogAssetId?' · '+asset.catalogAssetId:asset.generatedCutout&&asset.catalogRecordId?' · '+asset.catalogRecordId:''}`);
    status('plant-before-label',baseline?'Before · Standard upscale':`Before · ${labelVersion(parent)}`);
    status('plant-after-label',isCandidate?`After · ${labelVersion(candidate)}`:'After · no new candidate');
    applyBackground();
    status('plant-evidence','Loading verified versions…');
    try{
      const [before,after]=await Promise.all([api.plantReadVersion(asset.assetId,beforeVersion.versionId),isCandidate?api.plantReadVersion(asset.assetId,candidate.versionId):null]);
      if(current!==epoch)return;
      if(asset.kind==='cutout'){
        const pending=[image($('plant-before'),before,baseline?'Same-resolution standard upscale':'Parent plant cutout')];
        if(isCandidate)pending.push(image($('plant-after'),after,'Candidate plant cutout'));
        else $('plant-after').appendChild(element('p','Create a candidate to compare.'));
        await Promise.all(pending);
        if(current!==epoch)return;
        const hasApprovedCutout=asset.versions.some(v=>['create-cutout','base-cleanup'].includes(v.recipe)&&baseConfirmed(asset,v));
        $('plant-cutout-controls').hidden=fromQueue||(asset.generatedCutout&&(!hasApprovedCutout||candidate.versionId===asset.originalVersionId));
        $('plant-zoom-label').hidden=false;
        $('plant-reset-view').hidden=false;
        const cleanable=candidate.fileName.endsWith('.png')&&(!asset.generatedCutout||isCandidate);
        if(cleanable){
          $('plant-base-controls').hidden=false;
          $('plant-base-remove').disabled=false;
          baseNeedsConfirmation=needsBase&&!decision;
          $('plant-base-confirm-label').hidden=!baseNeedsConfirmation;
          status('plant-base-status',needsBase?'Checking the base for exposed roots or soil…':'Trace unwanted base material to make a separate local candidate.');
          if(needsBase){
            try{
              const audit=await api.plantBaseAudit(asset.assetId,candidate.versionId);
              if(current!==epoch)return;
              baseReady=audit.status!=='base-risk';
              if(baseReady&&decision)status('plant-base-status','The saved review decision applies to this exact version.');
              else if(baseReady)recordBaseView();
              else status('plant-base-status','Possible root ball or earthy base detected. Remove it or regenerate before accepting.');
            }catch(error){if(current!==epoch)return;baseReady=false;status('plant-base-status',error.message);}
          }
        }
      }else if(parent.fileName.endsWith('.glb')){
        const results=await Promise.allSettled([parse(before.bytes),isCandidate?parse(after.bytes):null]);
        const models=results.map(r=>r.status==='fulfilled'?r.value?.scene:null);
        if(current!==epoch){models.forEach(disposeObject);return;}
        const failed=results.find(r=>r.status==='rejected');
        if(failed){models.forEach(disposeObject);throw failed.reason;}
        const bounds=new THREE.Box3().setFromObject(models[0]);
        const center=bounds.getCenter(new THREE.Vector3());
        const dims=bounds.getSize(new THREE.Vector3());
        const span=Math.max(dims.x,dims.y,dims.z);
        if(bounds.isEmpty()||!Number.isFinite(span)||span<=0){models.forEach(disposeObject);throw new Error('Model has no visible bounds.');}
        try{
          previews.push(pairedModelPane($('plant-before'),models[0],center,span,light));
          if(models[1]){
            previews.push(pairedModelPane($('plant-after'),models[1],center.clone(),span,light));
            syncModels();
          }else $('plant-after').appendChild(element('p','Create a material candidate to compare.'));
        }catch(error){
          models.slice(previews.length).forEach(disposeObject);
          throw error;
        }
        $('plant-reset-view').hidden=false;
        const materials=glbJson((after||before).bytes).materials||[];
        $('plant-material-index').replaceChildren(...materials.map((m,i)=>new Option(m.name||`Material ${i+1}`,i)));
        $('plant-material-controls').hidden=fromQueue||!materials.length;
        $('plant-alpha').value='';$('plant-alpha-cutoff').value='';$('plant-rough').value='';$('plant-metal').value='';$('plant-normal').value='';
      }else{
        $('plant-before').appendChild(element('p','USDZ preview requires an external AR viewer. Import the paired GLB for material editing.'));
        status('plant-evidence','The preview format is unavailable.');
        return;
      }
      if(current!==epoch)return;
      const state=decision ? `Saved decision: ${decision.action==='accept'?'Use candidate':'Keep current'}.` : 'Inspect both views before choosing a decision.';
      savedChoice=decision?.action||null;
      const comparison = candidate.evidence?.sourceSupportedDetail?.detailComparison;
      let detailMessage = 'Learned detail is estimated. Keep current if the appearance does not improve. ';
      if (comparison?.status === 'pixel-identical-to-baseline') detailMessage = candidate.evidence?.reconstructionMode === 'standard-only'
        ? 'Only standard upscaling was applied because too little solid foliage supports reliable learned detail. Fine edges remain preserved. '
        : 'Learned detail is identical to the standard upscale. Use the original when extra resolution is unnecessary. ';
      else if (comparison?.status === 'measurable-detail-change-review-required') {
        detailMessage = `Compared with standard upscale, ${(comparison.changedForegroundFraction*100).toFixed(1)}% of plant pixels changed. Compare the leaf detail at full zoom before approval. `;
        if (candidate.evidence?.reconstructionMode === 'pixel-grid') detailMessage += `An exact ${candidate.evidence.exactPixelGridFactor}× duplicated pixel grid was detected and reconstructed; fine detail is estimated. `;
      }
      const resolution = ['upscale','detail'].includes(candidate.recipe) && candidate.evidence?.dimensions && candidate.evidence?.sourceDimensions ? `Resolution ${candidate.evidence.sourceDimensions.join(' × ')} → ${candidate.evidence.dimensions.join(' × ')}. ${candidate.recipe==='detail'?detailMessage:'Local resampling preserves source opacity at the new scale. '}` : '';
      status('plant-evidence',isCandidate?`Compared ${baseline?'standard upscale at the same resolution':labelVersion(parent)} → ${labelVersion(candidate)}. ${resolution}${candidate.evidence?.preservedNonJsonChunksSha256?'Binary geometry and non-material data preserved. ':''}${state}`:'Original version verified.');
      $('plant-keep').disabled=!isCandidate||Boolean(decision)||candidate.versionId===asset.acceptedVersionId;
      baseCandidateEligible=isCandidate&&!decision;
      $('plant-accept').disabled=!baseCandidateEligible||(baseNeedsConfirmation&&!baseApprovalReady());
      $('plant-rollback').disabled=asset.acceptedVersionId===asset.originalVersionId;
      setJobControls();setChoices();
    }catch(error){
      if(current===epoch){clearPreview();status('plant-evidence',`Preview unavailable: ${error.message||error}`);}
    }
  }
  function assetCaption(asset){
    const name=asset.plantName||asset.name;
    const kind=asset.kind==='cutout'?'2D cutout':'3D model';
    return `${name} · ${kind}${asset.catalogAssetId?' · '+asset.catalogAssetId:''}`;
  }

  async function refreshAssets(){
    const list=await api.plantList();
    assets=list;
    const available=assets.filter(asset=>!asset.unavailable);
    $('plant-select').replaceChildren(new Option('Select an asset',''),...available.map(asset=>new Option(assetCaption(asset),asset.assetId)));
    if(selected)selected=available.find(asset=>asset.assetId===selected.assetId)||null;
    if(!selected&&available.length){selected=available[0];versionId=selected.acceptedVersionId;}
    if(selected)$('plant-select').value=selected.assetId;
    versions();
  }

  function versions(){
    const select=$('plant-version-select');
    const items=selected?.versions||[];
    select.replaceChildren(...items.map(version=>{
      const accepted=version.versionId===selected.acceptedVersionId?' · Accepted':'';
      return new Option(labelVersion(version)+accepted,version.versionId);
    }));
    if(selected){
      if(!items.some(version=>version.versionId===versionId))versionId=selected.acceptedVersionId;
      select.value=versionId;
    }
    select.disabled=!selected;
  }

  async function reviewList(){
    await refreshAssets();
    if(activePage!=='review')return;
    const list=$('plant-review-list');list.replaceChildren();
    let pending=0;
    for(const asset of assets){
      if(asset.unavailable){list.appendChild(element('p',asset.error));continue;}
      for(const version of asset.versions){
        if(!version.parentVersionId)continue;
        const decision=asset.decisions.findLast(d=>d.versionId===version.versionId&&d.action!=='rollback');
        const needsRecheck=decision?.action==='accept'&&baseReviewRequired(asset,version)&&!baseConfirmed(asset,version);
        if(decision&&!needsRecheck)continue;
        const parent=asset.versions.find(item=>item.versionId===version.parentVersionId);
        pending++;
        const row=element('div',undefined,'plant-review-row'),text=element('div');
        text.append(element('strong',assetCaption(asset)),element('small',`${parent?labelVersion(parent):'Parent unavailable'} → ${labelVersion(version)} · Needs decision`));
        row.append(text,action('Review before & after',()=>{
          selected=asset;versionId=version.versionId;fromQueue=true;navigate('enhance');
        },'Open the exact parent and candidate side by side.'));
        list.append(row);
      }
    }
    if(!pending)list.append(element('p','No pending candidates. Create one in Enhance.','muted'));
  }
  async function catalog(query='',next='') {
    const request = ++catalogRequest;
    catalogQuery = query;
    pageToken = null;
    $('catalog-next').disabled = true;
    $('catalog-next').hidden = true;
    $('catalog-results').replaceChildren();
    $('catalog-detail').replaceChildren(element('p','Select a plant record.','muted'));
    status('catalog-status','Reading the clean catalog hub…');
    try {
      const result = await api.catalogList({query,pageToken:next});
      if (request !== catalogRequest) return;
      plants = result.plants;
      pageToken = result.nextPageToken;
      $('catalog-next').hidden = !pageToken;
      $('catalog-next').disabled = !pageToken;
      const list = $('catalog-results');
      for (const p of plants) {
        const row = element('div',undefined,'plant-record'), detail = element('div');
        detail.append(element('strong',p.name),element('small',`${p.slug} · ${p.botanicalName}`),element('small',`2D ${p.quality2d?.tier||'unscored'} · 3D ${p.quality3d?.tier||'unscored'}`));
        row.append(detail,action('Select',()=>selectRecord(p),'Inspect exact asset IDs, license and source variants.'));
        list.append(row);
      }
      status('catalog-status',plants.length ? `${plants.length} plant records · playground hub · read-only` : 'No plants found');
    } catch (error) {
      if (request !== catalogRequest) return;
      plants = [];
      status('catalog-status',error.message);
    }
  }
  function selectRecord(p){const detail=$('catalog-detail');detail.replaceChildren(element('h3',p.name),element('p',p.slug,'muted'),element('p',p.botanicalName));const form=element('form');for(const a of p.assets){const row=element('label',undefined,'plant-record'),cb=element('input');cb.type='checkbox';cb.value=a.assetId;cb.disabled=!a.available;cb.checked=a.available&&a.primary;const text=element('div');text.append(element('strong',`${a.kind==='cutout'?'2D cutout':'3D model'}${a.variant?' · '+a.variant:''}`),element('small',a.assetId),element('small',`${a.license||'unknown license'} · ${a.quality?.tier||'unscored'}${a.available?'':' · unavailable'}`));row.append(cb,text);form.append(row);}const importButton=element('button','Import selected assets','primary');importButton.type='submit';form.append(importButton);form.addEventListener('submit',async e=>{e.preventDefault();const assetIds=[...form.querySelectorAll('input:checked')].map(x=>x.value);if(!assetIds.length)return;importButton.disabled=true;status('catalog-status','Copying exact catalog assets to the local workspace…');try{const results=await api.catalogImport(p.slug,assetIds);const ok=results.filter(r=>r.asset);const failed=results.filter(r=>r.error);status('catalog-status',`${ok.length} imported${failed.length?`; ${failed.map(r=>r.error).join(' • ')}`:''}`);if(ok.length&&!failed.length&&activePage==='catalog'){selected=ok[0].asset;versionId=selected.originalVersionId;fromQueue=false;navigate('enhance');}}catch(e){status('catalog-status',e.message);}finally{importButton.disabled=false;}});detail.append(form);if(p.enabled&&p.botanicalName)detail.append(action('Create new cutout',()=>window.dispatchEvent(new CustomEvent('plant-create-cutout',{detail:{slug:p.slug,botanicalName:p.botanicalName}})),'Create a separate local image candidate for this exact catalog identity.'));}
  async function pollJob(job){
    if(typeof api.plantJobStatus!=='function'||activeJob!==job)return;
    try{
      const result=await api.plantJobStatus(job.id);
      if(activeJob!==job||job.canceling)return;
      const text=result?.message||result?.stage||result?.status;
      if(text){
        const progress=typeof result.progress==='number'?` · ${Math.round(result.progress)}%`:'';
        status('plant-job-status',`${text}${progress}`);
      }
    }catch{} // The candidate request itself reports terminal failures.
  }

  function openBaseEditor(){
    if(!selected||busy)return;
    const asset=selected,parentVersionId=versionId;
    const original=$('plant-after').querySelector('img')||$('plant-before').querySelector('img');
    if(!original||!original.naturalWidth)return;
    const dialog=element('dialog');dialog.className='plant-base-dialog';
    const heading=element('h3','Remove unwanted base');
    const help=element('p','Click around the roots or soil to trace the removal area. Trace the natural crown carefully.','muted');
    const info=element('p','Draw at least three points. Only the selected alpha will change.','muted');info.setAttribute('role','status');
    const canvas=element('canvas');
    const scale=Math.min(1,760/original.naturalWidth,560/original.naturalHeight);
    canvas.width=Math.max(1,Math.round(original.naturalWidth*scale));canvas.height=Math.max(1,Math.round(original.naturalHeight*scale));
    canvas.setAttribute('aria-label','Click around the unwanted plant base');
    const context=canvas.getContext('2d');let points=[],regions=[];
    function draw(){
      context.clearRect(0,0,canvas.width,canvas.height);context.drawImage(original,0,0,canvas.width,canvas.height);
      for(const region of [...regions,points]){
        if(!region.length)continue;context.beginPath();region.forEach(([x,y],i)=>i?context.lineTo(x*canvas.width,y*canvas.height):context.moveTo(x*canvas.width,y*canvas.height));
        if(region.length>=3){context.closePath();context.fillStyle='rgba(127,184,255,.28)';context.fill();}
        context.strokeStyle='#7fb8ff';context.lineWidth=2;context.stroke();
        for(const [x,y] of region){context.beginPath();context.arc(x*canvas.width,y*canvas.height,3,0,Math.PI*2);context.fillStyle='#7fb8ff';context.fill();}
      }
    }
    const row=element('div',undefined,'row');
    const addRegion=action('Add region',()=>{if(points.length<3||regions.length>=7){info.textContent='Draw three or more points around each unwanted region.';return;}regions.push(points);points=[];draw();});
    const undo=action('Undo point',()=>{if(points.length)points.pop();else if(regions.length)points=regions.pop();draw();});
    const cancel=action('Cancel',()=>dialog.close());
    const apply=element('button','Create cleanup candidate','primary');apply.type='button';
    canvas.onclick=event=>{if(points.length>=128)return;const rect=canvas.getBoundingClientRect();points.push([(event.clientX-rect.left)/rect.width,(event.clientY-rect.top)/rect.height]);draw();};
    apply.onclick=async()=>{
      const polygons=[...regions,...(points.length>=3?[points]:[])];
      if(!polygons.length||points.length>0&&points.length<3){info.textContent='Draw at least three points to enclose the unwanted base.';return;}
      apply.disabled=true;cancel.disabled=true;busy=true;setJobControls();info.textContent='Creating a local alpha-only cleanup…';
      try{
        const result=await api.plantBaseClean(asset.assetId,parentVersionId,polygons);
        const created=result.versions.at(-1);dialog.close();
        if(activePage==='enhance'&&selected?.assetId===asset.assetId&&versionId===parentVersionId){selected=result;versionId=created.versionId;versions();await compare();status('plant-job-status','Review the cleaned base before accepting.');}
      }catch(error){info.textContent=error.message;apply.disabled=false;cancel.disabled=false;}
      finally{busy=false;setJobControls();}
    };
    dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    row.append(cancel,undo,addRegion,apply);dialog.append(heading,help,canvas,info,row);document.body.append(dialog);draw();dialog.showModal();
  }

  async function runCandidate(recipe){
    if(!selected||busy)return;
    const asset=selected;
    const parentVersionId=versionId;
    const job=recipe==='material'?null:{id:crypto.randomUUID(),canceling:false};
    let poll=null;
    busy=true;activeJob=job;setJobControls();
    status('plant-job-status','Creating local candidate…');
    try{
      let result;
      if(recipe==='material'){
        const recipeFields={materialIndex:Number($('plant-material-index').value)};
        const alpha=$('plant-alpha').value,rough=$('plant-rough').value,metal=$('plant-metal').value,normal=$('plant-normal').value;
        if(alpha)recipeFields.alphaMode=alpha;
        const cutoff=$('plant-alpha-cutoff').value;if(cutoff!=='')recipeFields.alphaCutoff=Number(cutoff);
        if(rough!=='')recipeFields.roughness=Number(rough);
        if(metal!=='')recipeFields.metallic=Number(metal);if(normal!=='')recipeFields.normalScale=Number(normal);
        result=await api.plantMaterialCandidate(asset.assetId,parentVersionId,recipeFields);
      }else{
        poll=setInterval(()=>pollJob(job),1000);
        result=await api.plantAiCandidate(asset.assetId,parentVersionId,recipe,job.id,recipe==='texture'?Number($('plant-material-index').value):undefined);
      }
      const created=result.versions.findLast(v=>v.parentVersionId===parentVersionId&&!asset.versions.some(previous=>previous.versionId===v.versionId));
      if(!created)throw new Error('No candidate was returned.');
      const sameSelection=activePage==='enhance'&&selected?.assetId===asset.assetId&&versionId===parentVersionId;
      if(sameSelection){
        selected=result;versionId=created.versionId;versions();await compare();
        status('plant-job-status','Candidate ready. Review both versions.');
      }else{
        if(activePage==='review')await reviewList();
        status('plant-job-status','Candidate ready in the review queue.');
      }
    }catch(error){
      const message=job?.canceling?'Job canceled.':error.message||String(error);
      status('plant-job-status',selected?.assetId===asset.assetId?message:`${asset.plantName||asset.name}: ${message}`);
    }
    finally{if(poll!==null)clearInterval(poll);busy=false;activeJob=null;setJobControls();}
  }

  $('plant-cancel').onclick=async()=>{
    const job=activeJob;
    if(!job||job.canceling)return;
    job.canceling=true;setJobControls();status('plant-job-status','Canceling job…');
    try{await api.plantCancel(job.id);}catch(error){
      if(activeJob===job){job.canceling=false;setJobControls();status('plant-job-status',error.message);}
    }
  };

  $('catalog-search-form').addEventListener('submit',e=>{e.preventDefault();catalog($('catalog-search').value.trim());});
  $('catalog-refresh').onclick=()=>catalog(catalogQuery);
  $('catalog-browse').onclick=()=>{$('catalog-search').value='';catalog();};
  $('catalog-next').onclick=()=>{ if (pageToken) catalog(catalogQuery,pageToken); };
  $('plant-import').onclick=async()=>{
    try{
      const result=await api.plantImport();
      const imported=result.find(r=>r.asset);
      if(imported){selected=imported.asset;versionId=selected.originalVersionId;await refreshAssets();if(activePage==='enhance')await compare();}
      else if(result.some(r=>r.error))status('plant-evidence',result.map(r=>r.error).join(' • '));
    }catch(error){status('plant-evidence',error.message);}
  };
  $('plant-open-editor').onclick=()=>{
    const accepted=selected?.versions.find(version=>version.versionId===selected.acceptedVersionId);
    if(accepted?.fileName.endsWith('.glb'))window.dispatchEvent(new CustomEvent('plant-open-morphiv',{detail:{assetId:selected.assetId,versionId:accepted.versionId}}));
  };
  $('plant-select').onchange=()=>{
    selected=assets.find(a=>a.assetId===$('plant-select').value);
    versionId=selected?.acceptedVersionId;
    fromQueue=false;$('plant-back-review').hidden=true;
    versions();compare();
  };
  $('plant-version-select').onchange=()=>{versionId=$('plant-version-select').value;compare();};
  $('plant-background').onclick=()=>{
    light=!light;$('plant-background').textContent=light?'Graphite background':'Light background';applyBackground();recordBaseView();
  };
  $('plant-zoom').oninput=setZoom;
  $('plant-reset-view').onclick=()=>{
    $('plant-zoom').value='100';setZoom();
    for(const pane of previews)pane.controls.reset();
  };
  $('plant-back-review').onclick=()=>navigate('review');
  $('review-refresh').onclick=reviewList;
  $('plant-run-material').onclick=()=>runCandidate('material');
  $('plant-run-texture').onclick=()=>runCandidate('texture');
  $('plant-run-geometry').onclick=()=>runCandidate('geometry');
  $('plant-run-restore').onclick=()=>runCandidate('restore');
  $('plant-run-upscale').onclick=()=>runCandidate('upscale');
  $('plant-run-detail').onclick=()=>runCandidate('detail');
  $('plant-run-regenerate').onclick=()=>runCandidate('regenerate');
  $('plant-base-confirm').onchange=()=>{
    $('plant-accept').disabled=!baseCandidateEligible||(baseNeedsConfirmation&&!baseApprovalReady());
    if(choice==='accept'&&!$('plant-base-confirm').checked)choice=null;
    setChoices();
  };
  $('plant-base-remove').onclick=()=>openBaseEditor();
  $('plant-keep').onclick=()=>choose('reject');
  $('plant-accept').onclick=()=>choose('accept');
  function choose(next){choice=next;setChoices();}

  $('plant-save-decision').onclick=async()=>{
    if(!choice||!selected||savingDecision)return;
    const assetId=selected.assetId,candidateId=versionId,decision=choice;
    savingDecision=true;setChoices();
    try{
      const result=await api.plantDecision(assetId,candidateId,decision,$('plant-base-confirm').checked,[...baseViews]);
      assets=assets.map(asset=>asset.assetId===assetId?result:asset);
      if(activePage==='enhance'&&selected?.assetId===assetId){
        const sameVersion=versionId===candidateId;
        selected=result;versions();await compare();
        if(sameVersion&&selected?.assetId===assetId&&versionId===candidateId)status('plant-job-status','Review decision saved.');
      }else if(activePage==='review')await reviewList();
    }catch(error){if(selected?.assetId===assetId&&versionId===candidateId)status('plant-job-status',error.message);}
    finally{savingDecision=false;setChoices();}
  };
  $('plant-rollback').onclick=async()=>{
    if(!selected||savingDecision)return;
    const asset=selected;
    const startingVersionId=versionId;
    savingDecision=true;setChoices();$('plant-rollback').disabled=true;
    try{
      const result=await api.plantDecision(asset.assetId,asset.originalVersionId,'rollback');
      assets=assets.map(item=>item.assetId===asset.assetId?result:item);
      if(activePage==='enhance'&&selected?.assetId===asset.assetId){
        const sameVersion=versionId===startingVersionId;
        selected=result;if(sameVersion)versionId=asset.originalVersionId;
        versions();await compare();
        if(sameVersion&&selected?.assetId===asset.assetId&&versionId===asset.originalVersionId)status('plant-job-status','Original version restored.');
      }
    }catch(error){
      if(activePage==='enhance'&&selected?.assetId===asset.assetId&&versionId===startingVersionId){
        status('plant-job-status',error.message);$('plant-rollback').disabled=asset.acceptedVersionId===asset.originalVersionId;
      }
    }
    finally{savingDecision=false;setChoices();}
  };
  function updateExportOptions(){
    const size=$('plant-export-size').value,format=$('plant-export-format').value;
    $('plant-export-custom').hidden=size!=='custom';
    $('plant-export-quality-label').hidden=format!=='webp-lossy';
    const compression=$('plant-export-compression');
    const preserve=compression.querySelector('option[value="preserve"]');
    preserve.disabled=size!=='original'||format!=='png';
    if(preserve.disabled&&compression.value==='preserve')compression.value='standard';
  }
  $('plant-export-size').onchange=updateExportOptions;
  $('plant-export-format').onchange=updateExportOptions;
  $('plant-export').onclick=async()=>{
    if(!selected||exporting)return;
    const assetId=selected.assetId;
    exporting=true;updateAccepted();status('plant-export-status','Exporting accepted version…');
    try{
      const cutout=selected.kind==='cutout'?{size:$('plant-export-size').value,format:$('plant-export-format').value,compression:$('plant-export-compression').value,quality:Number($('plant-export-quality').value),width:Number($('plant-export-width').value),height:Number($('plant-export-height').value)}:undefined;
      const result=await api.plantExport(assetId,cutout);
      if(selected?.assetId!==assetId)return;
      if(result?.canceled||result?.cancelled){status('plant-export-status','Export canceled.');return;}
      const output=result?.paths||result?.files||result?.path||result?.directory||result?.destination;
      const paths=Array.isArray(output)?output.map(item=>typeof item==='string'?item:item.path||item.name).filter(Boolean).join(' • '):output;
      status('plant-export-status',result.arStatus==='failed'?`GLB exported; AR conversion failed: ${result.arError}. ${paths||''}`:(paths?`Exported to ${paths}`:'Accepted version exported.'));
    }catch(error){if(selected?.assetId===assetId)status('plant-export-status',error.message);}
    finally{exporting=false;updateAccepted();}
  };
  const tooltip=element('div',undefined,'plant-help-popover');tooltip.hidden=true;tooltip.setAttribute('role','tooltip');tooltip.id='plant-tooltip';document.body.append(tooltip);function help(e){const a=e.target.closest?.('[data-help]');if(!a)return;tooltip.textContent=a.dataset.help;a.setAttribute('aria-describedby',tooltip.id);const r=a.getBoundingClientRect();tooltip.hidden=false;tooltip.style.left=`${Math.min(r.left,window.innerWidth-310)}px`;tooltip.style.top=`${Math.min(r.bottom+5,window.innerHeight-80)}px`;}document.addEventListener('pointerover',help);document.addEventListener('focusin',help);document.addEventListener('pointerout',()=>{tooltip.hidden=true;});document.addEventListener('focusout',()=>{tooltip.hidden=true;});document.addEventListener('keydown',e=>{if(e.key==='Escape')tooltip.hidden=true;});
  return {
    async show(name){
      activePage=name;
      for(const part of ['catalog','enhance','review'])$(`plant-${part}`).hidden=part!==name;
      if(name!=='enhance')clearPreview();
      try{
        if(name==='catalog'&&!plants.length)await catalog();
        if(name==='enhance'){
          $('plant-back-review').hidden=!fromQueue;
          detailAvailable=await api.plantCapabilities().then(result=>result.detail===true).catch(()=>false);
          setJobControls();
          await refreshAssets();
          if(activePage==='enhance')await compare();
        }
        if(name==='review')await reviewList();
      }catch(error){status('plant-evidence',error.message);}
    },
    hide(){activePage=null;clearPreview();}
  };
}
