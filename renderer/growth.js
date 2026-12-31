import * as THREE from 'three';
import { parse, pairedModelPane, disposeObject } from './plant.js';
import { showCultivarObservations } from './growth-cultivar-evidence.js';

const $ = id => document.getElementById(id);
const stagesInOrder = [
  ['atPlanting', 'Planting'], ['year1', 'Year 1'], ['year3', 'Year 3'],
  ['year5', 'Year 5'], ['year10', 'Year 10'], ['year20', 'Year 20'], ['mature', 'Mature']
];
const caption = key => stagesInOrder.find(([value]) => value === key)?.[1] || key;
const plural = (number, word) => number + ' ' + word + (number === 1 ? '' : 's');
const status = (id, value) => { $(id).textContent = value; };
const display = value => typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(value);
const approved = stage => ['approve', 'approved', 'accept', 'accepted'].includes(stage?.decision);
const rejected = stage => ['reject', 'rejected'].includes(stage?.decision);
const visualHoldFor = stage => stage?.ownerVisualHold || stage?.evidence?.componentMorphology?.visualHold;
const decisionLabel = stage => visualHoldFor(stage) ? 'Visual hold' : approved(stage) ? 'Illustration approved' : rejected(stage) ? 'Rejected' : 'Needs review';
const AR_RECIPE='growth-ar-compatibility-v1';
const LOD_RECIPE='growth-lod-maple-moderate-v1';
const lodViews=['0','90','180','270','native'];

function observationDocumentation(observation) {
  const data=observation.documentation;
  if (!data) return ' · No documented specimen measurements or planting history.';
  const measured=data.dimensions;
  const range=value=>value?`${value.minimum}–${value.maximum} ${measured.unit}`:'unknown';
  const fields=[data.specimenId?`Specimen ${data.specimenId}`:'Specimen unknown',
    data.observedOn?`Observed ${data.observedOn}`:'Date unknown', data.plantedOn?`Planted ${data.plantedOn}`:'Planting date unknown',
    data.plantingStock||'Starting stock unknown',data.stockPropagation||'Propagation unknown',data.site||'Site unknown',
    data.management||'Management unknown', data.phenology||'Season unknown',data.continuity||'Continuity unknown'];
  if (measured) fields.push(`${measured.basis} height ${range(measured.height)}, spread ${range(measured.spread)}`,measured.method||'Measurement method unknown',measured.sourceUrl||'Measurement source unknown');
  else fields.push('No measured dimensions');
  if(data.plantingSourceUrl)fields.push(data.plantingSourceUrl);
  return ` · ${fields.join(' · ')}`;
}

export function createGrowthController(api) {
  let active = false;
  let assets = [];
  let jobs = [];
  let selectedAsset = '';
  let componentAssetId = null;
  let job = null;
  let stageKey = 'atPlanting';
  let epoch = 0;
  let busy = false;
  let stageVisible = false;
  let panes = [];
  let sync = false;
  let sameScale = false;
  let floweringReference = false;
  let pendingPhotos = null;
  let photoEpoch = 0;
  let photoUrls = [];
  let selectedPhoto = '';
  let photoComparing=false;
  let reviewedPhotoReady=null;
  let appearanceChoice=null;
  let captureInput = null;
  let captureJob = null;
  let captureActive = false;
  let captureAvailable = false;
  let fitAvailable=false;
  let fitInput=null;
  let fitActive=false;
  let fitJob=null;
  let fitUrls=[];
  let arVersion=null;
  let arEpoch=0;
  let arComparing=false;
  let arLoading=false;
  let arMutating=false;
  let arInspectedId=null;
  let arRecipe=AR_RECIPE;
  let arOptions=[];
  let arRecords=[];
  let lodSeen=new Set();
  let renderLight=false;
  let arPreviewUrls=[];
  let visualVersion=null;
  let visualKind='cutouts';
  let visualComparing=false;
  let visualLoading=false;
  let visualMutating=false;
  let visualEpoch=0;
  let visualSeen=new Set();

  const stage = () => job?.stages?.find(item => item.key === stageKey);
  const floweringReferenceAvailable = () => Boolean(job?.sourceVersionId && job?.sourceSha256 &&
    !job?.sourceAnchors?.length && job.stages?.length &&
    job.stages.every(item => item.evidence?.componentMorphology?.seasonProfile === 'vegetative'));
  const showingFloweringReference = () => floweringReference && floweringReferenceAvailable() &&
    !arComparing && !visualComparing && !photoComparing;
  const appearanceReady = () => !job?.photoReferences || (stage()?.appearanceReview?.decision === 'pass' && !stage()?.appearanceReviewStale);
  const masterApproved = () => approved(stage()) && appearanceReady() && !visualHoldFor(stage());
  const photoReviewKey = (photoSha256 = selectedPhoto) => JSON.stringify([job?.jobId,stageKey,stage()?.evidence?.candidateSha256,photoSha256]);
  const asset = () => assets.find(item => item.assetId === selectedAsset);
  const supported = item => item?.kind === 'model3d' && !item.unavailable && item.catalogRecordId && item.provenance?.license === 'owned' &&
    item.versions?.some(version => version.versionId === item.acceptedVersionId && version.fileName.endsWith('.glb'));
  const growthPresent = item => item?.growth || item?.catalogGrowth;
  const eligible = item => supported(item) && Boolean(growthPresent(item));
  const assetName = item => item?.plantName || item?.name || 'Plant';
  const variantName = item => item ? [assetName(item),item.name,item.catalogAssetId].filter(Boolean).join(' · ') : 'Plant';
  const stageCaption = () => caption(stageKey);
  const actualHeight = item => Number(item?.evidence?.actual?.heightM);
  function heightLabel(item) {
    const meters = actualHeight(item);
    if (!Number.isFinite(meters) || meters <= 0) return '';
    const feet = meters / 0.3048;
    return feet < 1 ? `${Math.round(feet * 12)} in` : `${feet.toFixed(2)} ft`;
  }
  function sharedScaleNote() {
    const current = stage();
    const mature = job?.stages?.find(item => item.key === 'mature');
    const currentHeight = actualHeight(current);
    const matureHeight = actualHeight(mature);
    if (currentHeight > 0 && matureHeight > 0 && current !== mature) {
      return `Shared physical scale. ${stageCaption()} model: ${heightLabel(current)} (${Math.round(currentHeight / matureHeight * 100)}% of the ${heightLabel(mature)} mature model). Choose Fit each to inspect small stages.`;
    }
    return 'Same physical camera scale for both models. Choose Fit each to inspect individual stages.';
  }


  function clearViews() {
    epoch++;
    stageVisible = false;
    reviewedPhotoReady = null;
    for (const pane of panes) pane.dispose();
    panes = [];
    for (const id of ['growth-stage-view', 'growth-mature-view']) $(id).replaceChildren();
    for(const url of arPreviewUrls)URL.revokeObjectURL(url);
    arPreviewUrls=[];
  }

  function setControls() {
    $('growth-refresh').disabled = busy;
    $('growth-asset').disabled = busy;
    $('growth-job').disabled = busy || !jobs.some(item => item.assetId === selectedAsset);
    $('growth-young-source').disabled = busy || $('growth-young-source').options.length<2 || $('growth-component').checked;
    $('growth-component-label').hidden = !asset()?.growthComponentProfile;
    $('growth-component').disabled = busy || Boolean($('growth-young-source').value);
    $('growth-component-description').textContent = asset()?.growthComponentProfile === 'japanese-laceleaf-maple'
      ? 'Develops inferred rooted branch groups and foliage from an open juvenile scaffold to the mature source. Plant age remains an estimate.'
      : ['siberian-iris','douglas-iris'].includes(asset()?.growthComponentProfile)
        ? 'Develops an illustrative foliage-season clump with local fan planes and alternative established occupancy. Compare the original flowering source separately. Age and renewal remain unverified.'
        : 'Changes identifiable stems, foliage and flower groups. Age and bloom states remain estimates.';
    const seedAvailable = asset()?.growthSeedScenarioEligible === true && $('growth-component').checked;
    $('growth-seed-label').hidden = !seedAvailable;
    $('growth-seed').disabled = busy || !seedAvailable;
    if (!seedAvailable) $('growth-seed').checked = false;
    $('growth-photos-import').disabled = busy || !eligible(asset());
    $('growth-photos-clear').hidden = !pendingPhotos;
    $('growth-photos-clear').disabled = busy;
    $('growth-generate').disabled = busy || !eligible(asset());
    $('growth-reset-view').disabled = !stageVisible||arComparing||visualComparing||photoComparing;
    const floweringControl=$('growth-flowering-reference');
    floweringControl.hidden=!floweringReferenceAvailable();
    floweringControl.disabled=busy||!stageVisible||arComparing||visualComparing||photoComparing;
    floweringControl.setAttribute('aria-pressed',String(showingFloweringReference()));
    floweringControl.textContent=showingFloweringReference()?'Show mature estimate':'Show flowering source';
    $('growth-scale').disabled = !stageVisible || showingFloweringReference();
    updateComparisonBackground();
    const visualHold = visualHoldFor(stage());
    $('growth-approve').disabled = busy || !stageVisible || !appearanceReady() || approved(stage()) || Boolean(visualHold) || showingFloweringReference();
    $('growth-reject').disabled = busy || !stageVisible || rejected(stage());
    $('growth-export').disabled = busy || !stageVisible || !masterApproved();
    $('growth-prototype').disabled = busy || !job?.stages?.length;
    renderArControls();
    renderVisualControls();
    renderPhotoReviewControls();
    $('growth-metal-baseline').disabled=busy||!job||$('growth-metal-baseline').options.length<2;
    $('growth-metal-run').disabled=busy||!stageVisible||!$('growth-metal-baseline').value;
    const dated=$('growth-capture-age').value!=='appearance-only';
    $('growth-capture-years').hidden=!dated;
    for(const id of ['growth-capture-choose','growth-capture-rights','growth-capture-specimen','growth-capture-age','growth-capture-years','growth-capture-notes'])$(id).disabled=busy||!captureAvailable;
    $('growth-capture-run').disabled=busy||!captureAvailable||!captureInput||!$('growth-capture-rights').value||!$('growth-capture-specimen').checked||!$('growth-capture-notes').value.trim()||(dated&&($('growth-capture-years').value===''||!Number.isFinite(Number($('growth-capture-years').value))||Number($('growth-capture-years').value)<0));
    $('growth-capture-cancel').hidden=!captureActive;
    $('growth-capture-progress').hidden=!captureActive;
    $('growth-capture-reveal').hidden=!captureJob||typeof api.captureReveal!=='function';
    for(const id of ['growth-fit-choose','growth-fit-rights','growth-fit-notes'])$(id).disabled=busy||!fitAvailable;
    $('growth-fit-run').disabled=busy||!fitAvailable||!fitInput||!$('growth-fit-rights').value||!$('growth-fit-notes').value.trim();
    $('growth-fit-cancel').hidden=!fitActive;
    $('growth-fit-reveal').hidden=!fitJob;
    for (const button of $('growth-timeline').querySelectorAll('button')) button.disabled = busy || !button.dataset.available;
  }

  function updateComparisonBackground() {
    const rendered=arComparing||visualComparing||photoComparing;
    for(const id of ['growth-stage-view','growth-mature-view'])$(id).classList.toggle('light',rendered&&renderLight);
    $('growth-scale').textContent=rendered?(renderLight?'Dark background':'Light background'):(sameScale?'Fit each':'Same scale');
    $('growth-scale').setAttribute('aria-pressed',String(rendered?renderLight:sameScale));
    $('growth-scale').dataset.help=rendered?'Toggle background brightness to inspect transparent plant edges.':'Toggle between fitted details and true relative growth size.';
  }

  function renderArControls() {
    const section=$('growth-ar-version');
    section.hidden=!masterApproved()||typeof api.growthArList!=='function';
    const ready=arVersion&&arVersion.decision!=='reject';
    const accepted=ready&&arVersion.decision==='approve';
    const lod=arRecipe===LOD_RECIPE;
    $('growth-ar-recipe-label').hidden=arOptions.length<2;
    $('growth-ar-recipe').hidden=arOptions.length<2;
    $('growth-ar-recipe').disabled=busy||arLoading;
    $('growth-ar-view-label').hidden=!(arComparing&&ready&&lod);
    $('growth-ar-view').hidden=!(arComparing&&ready&&lod);
    $('growth-ar-view').disabled=busy||arLoading;
    const master=stage()?.evidence;
    const evidence=ready?arVersion.evidence:master;
    const bytes=ready?evidence?.usdzBytes:evidence?.candidateBytes;
    const triangles=evidence?.actual?.triangles;
    status('growth-ar-heading',accepted?(lod?'LOD approved':'AR version approved'):ready?(lod?'LOD ready for review':'AR version ready for review'):'High-detail master approved');
    const reduction=ready&&lod&&evidence?.source?.triangles>0?(100*(1-evidence.actual.triangles/evidence.source.triangles)).toFixed(1)+'% fewer triangles':null;
    const overlap=ready&&lod&&Number.isFinite(evidence?.minimumSilhouetteIoU)?(100*evidence.minimumSilhouetteIoU).toFixed(2)+'% minimum silhouette overlap':null;
    status('growth-ar-metrics',[ready?'AR GLB + USDZ':'Master GLB',Number.isFinite(triangles)?display(triangles)+' triangles':null,Number.isFinite(bytes)?display(bytes/1e6)+' MB'+(ready?' USDZ':''):null,reduction,overlap].filter(Boolean).join(' · '));
    status('growth-ar-help',accepted?'Device performance has not been tested.':ready?(lod?'Review all four matching angles and the rendered native USDZ before approving.':'Compare the foliage, shape and base with the master before approving.'):(lod?'Create a measured lower-detail version for this exact tested mature master.':'Create a separate copy for AR. Your master stays unchanged.'));
    const primary=$('growth-ar-primary');
    primary.textContent=accepted?(lod?'Export LOD':'Export AR version'):ready?(lod?'Approve LOD':'Approve AR version'):(lod?'Create LOD':'Create AR version');
    primary.dataset.help=accepted?'Export the separately approved AR version and review receipt.':ready?'Approve this exact AR version independently of the master.':'Create an AR-compatible version from the approved master.';
    primary.disabled=busy||arLoading||!stageVisible||section.hidden||(ready&&!accepted&&arInspectedId!==arVersion.derivativeId);
    $('growth-ar-review-actions').hidden=!ready;
    $('growth-ar-keep').hidden=Boolean(accepted);
    $('growth-ar-compare').textContent=arComparing?'Mature reference':'Compare';
    $('growth-ar-compare').setAttribute('aria-pressed',String(arComparing));
    $('growth-ar-compare').disabled=busy||arLoading||(!stageVisible&&!arComparing)||!ready;
    $('growth-ar-keep').disabled=busy||arLoading||!ready;
  }

  async function refreshAr() {
    if(arMutating)return;
    const current=++arEpoch;
    arVersion=null;
    arRecords=[];arOptions=[];
    arInspectedId=null;lodSeen.clear();
    arComparing=false;
    arLoading=false;
    status('growth-ar-status','');
    if(!job||!masterApproved()||typeof api.growthArList!=='function'){renderArControls();return;}
    arLoading=true;
    renderArControls();
    try{
      const [records,options]=await Promise.all([api.growthArList(job.jobId,stageKey),typeof api.growthArOptions==='function'?api.growthArOptions(job.jobId,stageKey):[{recipe:AR_RECIPE,label:'Preserve geometry'}]]);
      if(current!==arEpoch||!active)return;
      arRecords=records;arOptions=options;
      if(!options.some(option=>option.recipe===arRecipe))arRecipe=AR_RECIPE;
      $('growth-ar-recipe').replaceChildren(...options.map(option=>new Option(option.label,option.recipe)));
      $('growth-ar-recipe').value=arRecipe;
      arVersion=records.find(item=>item.recipe===arRecipe&&item.decision!=='reject')||null;
    }catch(error){if(current===arEpoch)status('growth-ar-status',error.message);}
    finally{if(current===arEpoch){arLoading=false;renderArControls();}}
  }

  async function runArAction(action) {
    if(busy||arLoading||!job||!masterApproved()||!stageVisible)return;
    const jobId=job.jobId,key=stageKey,derivativeId=arVersion?.derivativeId;
    busy=true;
    arMutating=true;
    arEpoch++;
    setControls();
    status('growth-ar-status',action==='create'?'Creating AR-compatible version…':action==='export'?'Exporting approved AR version…':'Saving AR review…');
    try{
      if(action==='export'){
        const result=await api.growthArExport(jobId,key,derivativeId);
        if(job?.jobId===jobId&&stageKey===key)status('growth-ar-status',result?.canceled?'Export canceled.':'Exported to '+result.directory);
        return;
      }
      const result=action==='create'?await api.growthArCreate(jobId,key,arRecipe):await api.growthArReview(jobId,key,derivativeId,action);
      if(job?.jobId!==jobId||stageKey!==key)return;
      arVersion=result;
      arRecords=[result,...arRecords.filter(item=>item.derivativeId!==result.derivativeId)];
      if(action==='create'){arInspectedId=null;lodSeen.clear();}
      if(action==='reject'){arComparing=false;if(active)await showModels();}
      status('growth-ar-status',action==='create'?'AR version created. Review its geometry and rendered USDZ.':action==='approve'?'AR version approved.':'Master retained; AR version rejected.');
    }catch(error){if(job?.jobId===jobId&&stageKey===key)status('growth-ar-status',error.message);}
    finally{arMutating=false;busy=false;if(active){if(job?.jobId!==jobId||stageKey!==key)refreshAr();setControls();}}
  }

  $('growth-ar-recipe').onchange=()=>{
    arRecipe=$('growth-ar-recipe').value;
    arVersion=arRecords.find(item=>item.recipe===arRecipe&&item.decision!=='reject')||null;
    arInspectedId=null;lodSeen.clear();arComparing=false;
    showModels();
  };
  $('growth-ar-view').onchange=showModels;
  $('growth-ar-primary').onclick=()=>runArAction(arVersion?.decision==='approve'?'export':arVersion&&arVersion.decision!=='reject'?'approve':'create');
  $('growth-ar-keep').onclick=()=>runArAction('reject');
  $('growth-ar-compare').onclick=()=>{
    if(busy||!arVersion||arVersion.decision==='reject')return;
    visualComparing=false;photoComparing=false;
    arComparing=!arComparing;
    if(arComparing&&arRecipe===LOD_RECIPE)$('growth-ar-view').value='0';
    showModels();
  };

  const visualPairs=()=>visualKind==='cutouts'?[
    ['Front · 0°','view-000.png','Side · 90°','view-090.png'],
    ['Back · 180°','view-180.png','Opposite side · 270°','view-270.png']
  ]:[['Billboard GLB · front','glb-front.png','Billboard USDZ · front','usdz-front.png'],
    ['Billboard GLB · diagonal','glb-diagonal.png','Billboard USDZ · diagonal','usdz-diagonal.png'],
    ['Billboard GLB · elevated','glb-wide-elevated.png','Billboard USDZ · elevated','usdz-wide-elevated.png']];
  const visualName=()=>visualKind==='cutouts'?'cutouts':'billboard';
  const visualReady=()=>visualPairs().every((_,index)=>visualSeen.has(index));

  function renderVisualControls() {
    const section=$('growth-visual-version');
    section.hidden=!masterApproved()||typeof api.growthVisualList!=='function';
    const ready=Boolean(visualVersion);
    const accepted=ready&&visualVersion.decisions?.[visualKind]==='approve';
    const rejected=ready&&visualVersion.decisions?.[visualKind]==='reject';
    $('growth-visual-kind').disabled=busy||visualLoading||!ready;
    const evidence=visualVersion?.evidence;
    status('growth-visual-metrics',!ready?'':visualKind==='cutouts'?'4 transparent 1024 × 1024 PNG views':'4 triangles · '+display((evidence?.candidateBytes||0)/1e6)+' MB GLB · '+display((evidence?.usdzBytes||0)/1e6)+' MB USDZ');
    status('growth-visual-help',!ready?'Render plant-only transparent views and a separate distance representation from the approved master.':visualKind==='cutouts'?'Inspect all four plant-only views.': 'For distant viewing. The crossed planes can appear flat at elevated or diagonal angles.');
    const primary=$('growth-visual-primary');
    primary.textContent=!ready?'Create visual exports':accepted?'Export '+visualName():visualComparing&&visualReady()?'Approve '+visualName():'Review '+visualName();
    primary.disabled=busy||visualLoading||(!stageVisible&&!visualComparing)||section.hidden;
    if(visualComparing&&!visualReady()&&!accepted)primary.disabled=true;
    $('growth-visual-return').hidden=!visualComparing;
    $('growth-visual-return').disabled=busy;
    $('growth-visual-keep').hidden=!visualComparing||accepted||rejected;
    $('growth-visual-keep').disabled=busy;
    $('growth-visual-view-label').hidden=!visualComparing;
    $('growth-visual-view').hidden=!visualComparing;
    $('growth-visual-view').disabled=busy;
    $('growth-ar-primary').classList.toggle('ghost',(section.open&&!section.hidden)||photoComparing);
    $('growth-ar-primary').classList.toggle('primary',(!section.open||section.hidden)&&!photoComparing);
    primary.classList.toggle('ghost',photoComparing);primary.classList.toggle('primary',!photoComparing);
  }

  async function refreshVisual() {
    if(visualMutating)return;
    const current=++visualEpoch;
    visualVersion=null;visualComparing=false;visualLoading=false;visualSeen.clear();
    status('growth-visual-status','');
    if(!job||!masterApproved()||typeof api.growthVisualList!=='function'){renderVisualControls();return;}
    visualLoading=true;renderVisualControls();
    try{
      const records=await api.growthVisualList(job.jobId,stageKey);
      if(current!==visualEpoch||!active)return;
      visualVersion=records[0]||null;
    }catch(error){if(current===visualEpoch)status('growth-visual-status',error.message);}
    finally{if(current===visualEpoch){visualLoading=false;renderVisualControls();}}
  }

  function beginVisualReview() {
    if(!visualVersion)return;
    arComparing=false;photoComparing=false;visualComparing=true;visualSeen.clear();
    $('growth-visual-view').replaceChildren(...visualPairs().map((pair,index)=>new Option(visualKind==='cutouts'?pair[0]+' / '+pair[2]:['Front','Diagonal','Elevated'][index],String(index))));
    $('growth-visual-view').value='0';
    showModels();
  }

  async function runVisualAction(action) {
    if(busy||visualLoading||!job||!masterApproved())return;
    const jobId=job.jobId,key=stageKey,kind=visualKind,id=visualVersion?.derivativeId;
    busy=true;visualMutating=true;visualEpoch++;setControls();
    status('growth-visual-status',action==='create'?'Creating visual exports…':action==='export'?'Exporting '+visualName()+'…':'Saving review…');
    try{
      if(action==='export'){
        const result=await api.growthVisualExport(jobId,key,id,kind);
        if(job?.jobId===jobId&&stageKey===key)status('growth-visual-status',result?.canceled?'Export canceled.':'Exported to '+result.directory);
        return;
      }
      const result=action==='create'?await api.growthVisualCreate(jobId,key):await api.growthVisualReview(jobId,key,id,kind,action);
      if(job?.jobId!==jobId||stageKey!==key)return;
      visualVersion=result;
      if(action==='create')visualSeen.clear();
      if(action==='reject'){visualComparing=false;if(active)await showModels();}
      status('growth-visual-status',action==='create'?'Visual exports created. Review each representation separately.':action==='approve'?'Representation approved.':'Master retained; this representation rejected.');
    }catch(error){if(job?.jobId===jobId&&stageKey===key)status('growth-visual-status',error.message);}
    finally{visualMutating=false;busy=false;if(active){if(job?.jobId!==jobId||stageKey!==key)refreshVisual();setControls();}}
  }

  $('growth-visual-version').ontoggle=renderVisualControls;
  $('growth-visual-kind').onchange=()=>{visualKind=$('growth-visual-kind').value;visualSeen.clear();if(visualComparing)beginVisualReview();else renderVisualControls();};
  $('growth-visual-view').onchange=showModels;
  $('growth-visual-return').onclick=()=>{visualComparing=false;showModels();};
  $('growth-visual-keep').onclick=()=>runVisualAction('reject');
  $('growth-visual-primary').onclick=()=>{
    if(!visualVersion)return runVisualAction('create');
    if(visualVersion.decisions?.[visualKind]==='approve')return runVisualAction('export');
    if(visualComparing&&visualReady())return runVisualAction('approve');
    beginVisualReview();
  };

  function renderMetalChoices() {
    const picker=$('growth-metal-baseline');
    const selected=picker.value;
    const actual=stage()?.evidence;
    const alternatives=jobs.filter(item=>job&&item.jobId!==job.jobId&&item.assetId===job.assetId&&item.catalogAssetId===job.catalogAssetId&&item.sourceSha256===job.sourceSha256&&item.stages.some(s=>s.key===stageKey&&s.evidence?.candidateSha256!==actual?.candidateSha256&&s.evidence?.sourceSha256===actual?.sourceSha256&&s.evidence?.ageSource?.assetId===actual?.ageSource?.assetId&&s.evidence?.ageSource?.catalogAssetId===actual?.ageSource?.catalogAssetId&&['heightFt','spreadFt'].every(k=>Number.isFinite(actual?.target?.[k])&&actual.target[k]>0&&s.evidence?.target?.[k]===actual.target[k])));
    picker.replaceChildren(new Option('Choose comparison set',''),...alternatives.map(item=>new Option(new Date(item.createdAt).toLocaleString()+(item.photoReferences?' · Photos':''),item.jobId)));
    if(alternatives.some(item=>item.jobId===selected))picker.value=selected;
    $('growth-metal-results').replaceChildren();
    status('growth-metal-status',alternatives.length?'Choose a comparison set for this stage.':'Generate two distinct sets to compare the same growth stage.');
  }
  function clearFitPreview(){
    for(const u of fitUrls)URL.revokeObjectURL(u);
    fitUrls=[];
    $('growth-fit-preview').hidden=true;
    $('growth-fit-before').removeAttribute('src');$('growth-fit-after').removeAttribute('src');
  }
  async function showFitPreview(jobId){
    clearFitPreview();
    const result=await api.growthFitPreview(jobId);
    if(jobId!==fitJob)return;
    for(const [key,id] of [['before','growth-fit-before'],['after','growth-fit-after']]){
      const bytes=result[key]?.data||result[key];
      const url=URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:result.mimeType||'image/png'}));
      fitUrls.push(url);$(id).src=url;
    }
    $('growth-fit-preview').hidden=false;
  }

  function renderPhotoReviewControls() {
    const references=job?.photoReferences?.references||[];
    const photo=references.find(item=>item.sha256===selectedPhoto);
    const compare=$('growth-photo-compare');
    compare.hidden=!photo;
    compare.disabled=busy||(!stageVisible&&!photoComparing);
    compare.textContent=photoComparing?'Return to 3D':'Compare with real photo';
    $('growth-appearance-review').hidden=!photoComparing||!photo;
    for(const [id,choice] of [['growth-appearance-pass','pass'],['growth-appearance-work','needs-work']]){
      $(id).disabled=busy||reviewedPhotoReady!==photoReviewKey(photo?.sha256);
      $(id).setAttribute('aria-pressed',String(appearanceChoice===choice));
    }
    $('growth-appearance-notes').disabled=busy;
    $('growth-appearance-save').disabled=busy||!appearanceChoice||!photo||reviewedPhotoReady!==photoReviewKey(photo.sha256);
    const verdict=stage()?.appearanceReview;
    status('growth-appearance-verdict',stage()?.appearanceReviewStale?'Real-photo review is stale. Compare again before approval.':verdict?(verdict.decision==='needs-work'?'Real-photo appearance review: Needs work.':'Real-photo appearance review: Pass · '+(verdict.binding?.stageAgeMatch?'photo age label matched; scientific age unverified':'appearance only, age unverified')):references.length?'Real-photo appearance review pending.':'Attach a real photo for appearance review.');
  }

  function resetAppearanceChoice() {
    reviewedPhotoReady=null;
    const review=stage()?.appearanceReview;
    appearanceChoice=review?.binding?.photoSha256===selectedPhoto?review.decision:null;
    $('growth-appearance-notes').value=appearanceChoice?review.notes||'':'';
    status('growth-appearance-status','Compare the rendered plant with this real photograph.');
  }

  $('growth-photo-compare').onclick=()=>{
    if(busy||!selectedPhoto)return;
    photoComparing=!photoComparing;
    if(photoComparing){arComparing=false;visualComparing=false;resetAppearanceChoice();}
    showModels();
  };
  $('growth-appearance-pass').onclick=()=>{appearanceChoice='pass';renderPhotoReviewControls();};
  $('growth-appearance-work').onclick=()=>{appearanceChoice='needs-work';renderPhotoReviewControls();};
  $('growth-appearance-save').onclick=async()=>{
    if(busy||!job||!appearanceChoice||reviewedPhotoReady!==photoReviewKey())return;
    const jobId=job.jobId,key=stageKey,sha=selectedPhoto,decision=appearanceChoice;
    busy=true;setControls();
    try{
      const updated=await api.growthAppearanceReview(jobId,key,sha,decision,$('growth-appearance-notes').value);
      jobs=jobs.map(item=>item.jobId===updated.jobId?updated:item);
      if(job?.jobId===jobId&&stageKey===key){job=updated;renderTimeline();refreshAr();refreshVisual();status('growth-appearance-status','Appearance verdict saved against the selected photograph.');}
    }catch(error){status('growth-appearance-status',error.message);}
    finally{busy=false;if(active)setControls();}
  };

  function clearPhotoViews() {
    photoEpoch++;
    for (const url of photoUrls) URL.revokeObjectURL(url);
    photoUrls = [];
    $('growth-photos-list').replaceChildren();
    $('growth-observed-list').replaceChildren();
    $('growth-context-list').replaceChildren();
    $('growth-observed-photos').hidden=true;
  }

  function photoImage(record, current, readPhoto) {
    const image = document.createElement('img');
    image.alt = `Reference photograph of ${record.taxon.scientificName}`;
    readPhoto(record.sha256).then(value => {
      if (current!==photoEpoch || !active) return;
      const bytes = value.bytes?.data || value.bytes;
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:value.mimeType}));
      photoUrls.push(url);
      image.src = url;
    }).catch(error => {
      if (current===photoEpoch && active) image.alt = `Reference unavailable: ${error.message}`;
    });
    return image;
  }

  function observedPhotoCard(record, title, count, current, readPhoto, age = null, alternatives = []) {
    const card = document.createElement('article');
    card.className = 'growth-observed-card';
    const heading = document.createElement('h5');
    heading.textContent = title;
    const scope = document.createElement('p');
    scope.textContent = record.taxonScope==='species-context-only' || !record.exactTaxonMatch
      ? 'Species context · cultivar unverified'
      : record.taxon.scientificName + (record.taxon.cultivar ? ' · '+record.taxon.cultivar : '');
    const photoCount = document.createElement('p');
    photoCount.className = 'muted';
    photoCount.textContent = plural(count, 'photo') + (count>1 ? ' at this planting age' : '');
    const sourceLabel = document.createElement('p');
    sourceLabel.className = 'muted';
    sourceLabel.textContent = (record.observations.find(observation => age !== null && observation.convention === 'years-after-landscape-planting' && observation.ageYears === age) || record.observations[0]).label;
    const rights = document.createElement('p');
    rights.className = 'muted';
    rights.textContent = record.license + (record.usage==='private-visual-review-only' ? ' · private review only' : '');
    const evidence = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Evidence and source';
    evidence.append(summary);
    for (const observation of record.observations) {
      const detail = document.createElement('p');
      detail.textContent = `${observation.label} · ${observation.convention} · ${observation.context}` + observationDocumentation(observation);
      const source = document.createElement('p');
      source.textContent = observation.ageSourceUrl;
      evidence.append(detail, source);
    }
    const attribution = document.createElement('p');
    attribution.textContent = `${record.attribution} · ${record.license} · ${record.sourceUrl}`;
    evidence.append(attribution);
    card.append(photoImage(record,current,readPhoto), heading, sourceLabel, scope, photoCount, rights);
    if (alternatives.length > 1) {
      const selector = document.createElement('select');
      selector.setAttribute('aria-label', `Choose photograph for ${title}`);
      selector.replaceChildren(...alternatives.map(item => new Option(item.observations[0].label + ' · ' + item.attribution, item.sha256)));
      selector.value = record.sha256;
      selector.onchange = () => { selectedPhoto = selector.value; renderPhotos(); };
      card.append(selector);
    }
    card.append(evidence);
    return card;
  }

  function renderObservedPhotos(current) {
    // Render the pending attachment immediately; saved job review remains bound to its own photos.
    const references = pendingPhotos || job?.photoReferences;
    if (!references?.references?.length) return;
    const pending = Boolean(pendingPhotos);
    const assetId = selectedAsset;
    const jobId = job?.jobId;
    const manifest = {id:references.id, manifestSha256:references.manifestSha256};
    const readPhoto = sha256 => pending
      ? api.growthReadPendingPhoto(assetId,manifest,sha256)
      : api.growthReadPhoto(jobId,sha256);
    const ageGroups = new Map();
    const context = [];
    const seen = new Set();
    for (const record of references.references) {
      if (seen.has(record.sha256)) continue;
      seen.add(record.sha256);
      const ages = [...new Set(record.observations
        .filter(observation => observation.convention==='years-after-landscape-planting' &&
          Number.isFinite(observation.ageYears) && observation.ageYears>=0)
        .map(observation => observation.ageYears))];
      // An image with conflicting numeric ages cannot establish a unique chronological observation.
      if (ages.length!==1) {
        context.push(record);
        continue;
      }
      const age = ages[0];
      if (!ageGroups.has(age)) ageGroups.set(age,[]);
      ageGroups.get(age).push(record);
    }
    const panel = $('growth-observed-photos');
    panel.hidden = false;
    const speciesContext = references.references.some(record => record.taxonScope === 'species-context-only');
    status('growth-observed-count',`${plural(ageGroups.size,'observed age')} · ${plural(seen.size,'photo')}` + (speciesContext ? ' · includes species context' : ''));
    status('growth-observed-note',(pending ? 'Pending attachment. ' : '')+
      'Documented elapsed years since landscape planting. This evidence is separate from generated stage estimates. Photos may show different individuals. Species-context ages do not establish the selected cultivar’s age.');
    if (!panel.open) return;
    for (const [age, records] of [...ageGroups].sort(([a],[b])=>a-b)) {
      const representative = records.find(record=>record.sha256===selectedPhoto) || records[0];
      const label = age===0 ? 'Planting day' :
        `${display(age)} ${age===1?'year':'years'} after planting`;
      $('growth-observed-list').append(observedPhotoCard(representative,label,records.length,current,readPhoto,age,records));
    }
    $('growth-context-photos').hidden = !context.length;
    for (const record of context) {
      $('growth-context-list').append(observedPhotoCard(record,record.observations[0].label,1,current,readPhoto));
    }
  }

  function renderPhotos() {
    clearPhotoViews();
    const current = photoEpoch;
    renderObservedPhotos(current);
    const references = job?.photoReferences;
    const picker = $('growth-photo-choice');
    const pending = pendingPhotos?.references?.length;
    const note = pending ? `${plural(pending, 'photo')} attached for the next growth set. ` : '';
    if (!references?.references?.length) {
      picker.hidden=true;
      status('growth-photos-status', note || 'Attach documented reference photos before generating stages.');
      return;
    }
    const assigned = references.assignments?.[stageKey] || [];
    status('growth-photos-status', note + (assigned.length ? `${plural(assigned.length, 'observation')} relevant to ${stageCaption()}. Other photos are shown for context.` : 'No timed reference for this stage. Showing appearance context.'));
    const ordered = [...references.references].sort((a,b) => Number(assigned.some(item=>item.sha256===b.sha256))-Number(assigned.some(item=>item.sha256===a.sha256)));
    const selected = ordered.find(record=>record.sha256===selectedPhoto) || ordered[0];
    picker.replaceChildren(...ordered.map(record=>new Option(record.observations[0]?.label + ' · ' + record.attribution, record.sha256)));
    picker.value=selected.sha256;
    selectedPhoto=selected.sha256;
    picker.hidden=ordered.length<2;
    for (const record of [selected]) {
      const card = document.createElement('article');
      card.className = 'growth-photo';
      const jobId = job.jobId;
      const image = photoImage(record,current,sha256=>api.growthReadPhoto(jobId,sha256));
      const detail = document.createElement('div');
      const title = document.createElement('h4');
      title.textContent = record.taxon.scientificName + (record.taxon.cultivar ? ' · ' + record.taxon.cultivar : '');
      const match = document.createElement('p');
      const observations = assigned.filter(item=>item.sha256===record.sha256);
      match.textContent = record.taxonScope==='species-context-only' || !record.exactTaxonMatch ? 'Species context · cultivar identity unverified' : observations.some(item=>item.match==='exact-landscape-age') ? 'Elapsed landscape age label · verify measurements and stock' : 'Appearance context · stage age unverified';
      const attribution = document.createElement('p');
      attribution.className = 'muted';
      attribution.textContent = `${record.attribution} · ${record.license}` + (record.usage==='private-visual-review-only' ? ' · private review only' : '');
      const evidence = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Photo evidence and source';
      evidence.append(summary);
      for (const observation of record.observations) {
        const line = document.createElement('p');
        line.textContent = `${observation.label} · ${observation.convention} · ${observation.context}` + observationDocumentation(observation);
        evidence.append(line);
        const source = document.createElement('p');
        source.textContent = observation.ageSourceUrl;
        evidence.append(source);
      }
      const source = document.createElement('p');
      source.textContent = record.sourceUrl;
      evidence.append(source);
      detail.append(title,match,attribution,evidence);
      card.append(image,detail);
      $('growth-photos-list').append(card);
    }
  }

  function emptyPreview(message) {
    for (const id of ['growth-stage-view', 'growth-mature-view']) {
      const content = document.createElement('p');
      content.textContent = message;
      $(id).appendChild(content);
    }
  }

  function renderTimeline() {
    $('growth-timeline').replaceChildren(...stagesInOrder.map(([key, label]) => {
      const entry = job?.stages?.find(item => item.key === key);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.setAttribute('aria-pressed', String(key === stageKey && Boolean(entry)));
      const title = document.createElement('span');
      title.textContent = label;
      const detail = document.createElement('small');
      detail.textContent = entry ? (entry.ownerRepeatedGeometry?.length || entry.evidence?.architectureComparison?.status==='verified-repeat' ? (visualHoldFor(entry)?'Repeated shape · held':'Repeated shape · evidence reviewed') : decisionLabel(entry)) : 'Unavailable';
      if (entry) button.dataset.available = 'true';
      button.append(title, detail);
      button.addEventListener('click', () => {
        if (busy || !entry) return;
        stageKey = key;
        selectedPhoto = '';
        renderJob();
      });
      return button;
    }));
    setControls();
  }

  function renderEvidence(evidence = {}) {
    const list = $('growth-evidence');
    const detailList=$('growth-detail-evidence');
    list.replaceChildren();
    detailList.replaceChildren();
    function append(label, value, technical=false) {
      if (value === undefined || value === null || value === '') return;
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = display(value);
      (technical?detailList:list).append(dt, dd);
    }
    append('Stage', stage() ? stageCaption() : null);
    append('Scientific age verification', 'Unverified · exact ages require identity, site and age-specific plant evidence.');
    for(const issue of evidence.ageSource?.growthReviewIssues??job?.growthReviewIssues??[]){
      if(issue.assetId && issue.assetId!==(evidence.ageSource?.catalogAssetId??job?.catalogAssetId))continue;
      const stageField='growth.'+stage()?.key;
      if(/^growth\.(atPlanting|year1|year3|year5|year10|year20|mature)(\.|$)/.test(issue.field) && issue.field!==stageField && !issue.field.startsWith(stageField+'.'))continue;
      append('Catalog science review · '+issue.status,issue.field+' · '+issue.reason);
      append('Review sources',issue.sourceUrls?.join(' · '),true);
    }
    append('Mature envelope', evidence.matureEnvelopeRepeated ? 'Catalog repeats its mature target for this stage. Plant survival, renewal and seasonal appearance are unverified.' : null);
    append('Architecture comparison', stage()?.ownerRepeatedGeometry?.length ?
      'The same geometry is used at '+stage().ownerRepeatedGeometry.map(caption).join(', ')+'. Mature stability and renewal require separate evidence.' :
      evidence.architectureComparison?.status==='verified-repeat' ? 'Same normalized geometry as '+caption(evidence.architectureComparison.previousStage)+'. No separate age-specific shape established.' : null);
    const silhouette = evidence.visualGeometryMetrics;
    if (silhouette?.version === 'geometry-silhouette-v1') {
      const percent = value => Number.isFinite(value) ? `${(100 * value).toFixed(1)}%` : 'Unavailable';
      append('Normalized geometry overlap', silhouette.comparison ? `${percent(silhouette.comparison.meanIoU)} versus ${caption(silhouette.comparison.previousStage)} across front, side and top views.` : 'First stage in sequence.');
      append('Untextured projected coverage', percent(silhouette.normalized?.meanCoverage), true);
      append('Untextured projected porosity', percent(silhouette.normalized?.meanPorosity), true);
      append('Geometry measurement limits', 'Triangle projections exclude alpha, materials and lighting; age and appearance require independent evidence.');
    }
    append('Growth scenario', evidence.componentMorphology?.growthScenario === 'seed-grown-iris' ? 'Seed-grown iris · illustrative foliage-season development' : null);
    append('Seedling planting target', evidence.scenarioPlantingSize ? (evidence.scenarioPlantingSize.illustratedHeightFt * 12) + ' in height · USDA seedling scenario; spread estimated' : null);
    append('Architecture scenario', evidence.componentMorphology?.establishedArchitectureScenario);
    append('Architecture evidence limits', evidence.componentMorphology?.establishedArchitectureBasis);
    append('Illustrative fan clusters', evidence.componentMorphology?.illustrativeBasalClusterCount);
    append('Scenario evidence', evidence.componentMorphology?.scenarioBasis, true);
    append('Stage source', evidence.ageSource?.sourceName);
    append('Assigned age source', evidence.ageSource ? evidence.ageSource.role + ' · age unverified' : null);
    append('Scale review', evidence.scaleReview);
    append('Source stem parts retained', evidence.componentMorphology?.retainedStemSegments);
    append('Inferred grounded branch components retained', evidence.componentMorphology?.retainedRootConnectedComponents);
    append('Branch development evidence', evidence.componentMorphology?.branchRetentionEstimate, true);
    append('Scientific age', 'Unverified estimate');
    append('Season example', evidence.componentMorphology?.seasonProfile==='vegetative' ? 'Matched foliage season across the growth set. Flowering source is a separate appearance reference.' : evidence.componentMorphology?.seasonScenario || evidence.componentMorphology?.growthScenario);
    append('Source flowering groups (illustrative)', evidence.componentMorphology?.retainedInferredFlowerGroups);
    append('Source leaf and stalk groups retained', evidence.componentMorphology?.retainedFanCount);
    append('Grounded source leaf and stalk groups', evidence.componentMorphology?.groundedFanCount);
    append('Growth evidence hold', evidence.componentMorphology?.scienceHold, true);
    append('Visual review hold', visualHoldFor(stage()));
    append('Visual review note', evidence.componentMorphology?.visualReviewNote, true);
    append('Source basal cluster radius (m)', evidence.componentMorphology?.sourceBaseRadiusM, true);
    append('Adjusted basal radius before scaling (m)', evidence.componentMorphology?.candidateBaseRadiusPreResizeM, true);
    append('Source foliage cards retained', evidence.componentMorphology?.retainedCardComponents);
    append('Inferred source foliage attachments', evidence.componentMorphology?.cardAttachmentCount, true);
    append('Uncertain source foliage attachments', evidence.componentMorphology?.ambiguousAttachmentCount, true);
    append('Source scale: height', evidence.transformation?.heightScale, true);
    append('Source scale: spread', evidence.transformation?.spreadScale, true);
    const target = evidence.target || evidence.catalogStage || evidence.stage || evidence;
    append('Height estimate (ft)', target.heightFt ?? target.estimatedHeightFt);
    append('Spread estimate (ft)', target.spreadFt ?? target.estimatedSpreadFt);
    append('Target growth form', target.form);
    append('Target canopy density', target.canopyDensity);
    append('Density evidence', evidence.componentMorphology?.densityEstimate ||
      (evidence.foliage?.eligibleFoliageComponents === 0 ? 'Source density retained; target unverified.' : null));
    const geometry = evidence.actual || evidence.geometry || evidence.output || evidence;
    append('Measured model height (m)', geometry.heightM, true);
    append('Measured model spread (m)', geometry.spreadM, true);
    append('Triangles', geometry.triangles ?? geometry.triangleCount);
    const bytes = evidence.candidateBytes ?? geometry.bytes ?? geometry.byteLength ?? geometry.fileSize;
    if (typeof bytes === 'number') append('Size (MiB)', bytes / 1048576);
    if (Array.isArray(geometry.minimumM)) append('Model base elevation (m)', geometry.minimumM[2], true);
    append('Foliage components removed', evidence.foliage?.removedFoliageComponents);
    append('Foliage method', evidence.foliage?.method, true);
    append('Bloom changes', evidence.flowerChanges, true);
    append('AR validation', evidence.arStatus);
    append('On-device performance', evidence.mobileBudget?.onDevicePerformance, true);
    append('Growth source at generation', job?.growthSource || 'Unrecorded', true);
    append('Form source at generation', job?.formSource || 'Unrecorded', true);
    append('Catalog aspect-ratio shift (descriptor)', job?.aspectRatioShift || job?.evidence?.growth?.aspectRatioShift || 'Unrecorded', true);
  }

  function linkCameras() {
    for (const [index, pane] of panes.entries()) {
      pane.controls.addEventListener('change', () => {
        if (sync) return;
        sync = true;
        try {
          const peer = panes[1 - index];
          if (!peer) return;
          const factor=peer.viewSpan/pane.viewSpan;
          peer.camera.position.copy(pane.camera.position).multiplyScalar(factor);
          peer.camera.zoom = pane.camera.zoom;
          peer.camera.updateProjectionMatrix();
          peer.controls.target.copy(pane.controls.target).multiplyScalar(factor);
          peer.controls.update();
          peer.draw();
        } finally { sync = false; }
      });
    }
  }

  async function showRenderedPair(pairs,current) {
    const images=pairs.map(([pane,id,alt,value,mime='image/png'])=>{
      const image=document.createElement('img');
      image.id=id;image.alt=alt;image.className='growth-ar-render-image';
      const url=URL.createObjectURL(new Blob([new Uint8Array(value.data||value)],{type:mime}));
      arPreviewUrls.push(url);image.src=url;$(pane).appendChild(image);return image;
    });
    await Promise.all(images.map(image=>image.decode()));
    return current===epoch&&active;
  }

  async function showModels() {
    clearViews();
    const current = epoch;
    const currentJob = job;
    const currentStage = stage();
    const comparison=arComparing&&arVersion?.decision!=='reject'&&arVersion;
    const flowering=showingFloweringReference();
    status('growth-reference-label',comparison?'AR version · rendered USDZ':flowering?'Original flowering source · age unverified':['Mature reference',heightLabel(currentJob?.stages?.find(item=>item.key==='mature'))].filter(Boolean).join(' · '));
    status('growth-stage-label',comparison?'High-detail master · rendered GLB':[stageCaption(),heightLabel(currentStage)].filter(Boolean).join(' · '));
    status('growth-camera-note',comparison?'Matched camera and stage size. Return to the mature reference to orbit the models.':flowering?'Independent source season example; both models are fitted separately. Flowering does not indicate a particular landscape age.':sameScale?sharedScaleNote():'Both stages are fitted for detail. Drag to rotate, scroll to zoom.');
    if (!currentJob || !currentStage) {
      emptyPreview('Generate growth stages to view the models.');
      status('growth-review-status','Select a generated stage to review.');
      setControls();
      return;
    }
    status('growth-review-status', 'Loading verified growth stage…');
    setControls();

    try {
      if(photoComparing&&selectedPhoto){
        const photo=job.photoReferences?.references.find(item=>item.sha256===selectedPhoto);
        if(!photo)throw new Error('Choose a documented real photograph.');
        status('growth-stage-label','Stage estimate · rendered GLB');
        status('growth-reference-label','Real photograph · '+(photo.taxonScope==='species-context-only'?'species context':'matched taxon'));
        status('growth-camera-note','The model and photo are independently framed. Inspect form, foliage, flowers and the base; age confidence is listed in the photo evidence.');
        const [left,right]=await Promise.all([api.growthRead(currentJob.jobId,currentStage.key,true),api.growthReadPhoto(currentJob.jobId,photo.sha256)]);
        if(current!==epoch||!active)return;
        currentStage.appearanceReviewStale=left.appearanceReviewStale;
        if(!left.preview)throw new Error('The stage render is unavailable. Regenerate to compare it with a photograph.');
        if(!await showRenderedPair([['growth-stage-view','growth-photo-model','Rendered stage estimate',left.preview],['growth-mature-view','growth-photo-real','Real plant photograph',right.bytes,right.mimeType]],current))return;
        reviewedPhotoReady=photoReviewKey(photo.sha256);stageVisible=true;renderEvidence(currentStage.evidence);
        status('growth-review-status','Real-photo comparison loaded. An appearance pass is required before approving this stage.');
        return;
      }
      if(visualComparing&&visualVersion){
        const index=Number($('growth-visual-view').value);
        const pair=visualPairs()[index];
        if(!pair)throw new Error('Select a visual review view.');
        status('growth-stage-label',pair[0]);status('growth-reference-label',pair[2]);
        status('growth-camera-note',visualKind==='cutouts'?'Plant-only eye-level views on a transparent background.':'Matched GLB and native USDZ billboard views.');
        const [left,right]=await Promise.all([pair[1],pair[3]].map(name=>api.growthVisualRead(currentJob.jobId,currentStage.key,visualVersion.derivativeId,name)));
        if(current!==epoch||!active)return;
        if(!await showRenderedPair([['growth-stage-view','growth-visual-left',pair[0],left.bytes],['growth-mature-view','growth-visual-right',pair[2],right.bytes]],current))return;
        visualSeen.add(index);stageVisible=true;
        renderEvidence(currentStage.evidence);
        status('growth-review-status','Visual comparison loaded from verified artifacts.');
        status('growth-visual-status',visualSeen.size+' of '+visualPairs().length+' view pairs loaded. '+(visualReady()?'Available for approval.':'Choose remaining views.'));
        return;
      }
      if(comparison&&comparison.recipe===LOD_RECIPE&&$('growth-ar-view').value!=='native'){
        const angle=$('growth-ar-view').value;
        const view=await api.growthArLodView(currentJob.jobId,currentStage.key,comparison.derivativeId,Number(angle));
        if(current!==epoch||!active)return;
        status('growth-stage-label','High-detail master · '+angle+'°');
        status('growth-reference-label','Moderate LOD · '+angle+'°');
        status('growth-camera-note','Matched orthographic views at the same stage size.');
        if(!await showRenderedPair([['growth-stage-view','growth-ar-master-image','Master silhouette',view.master],['growth-mature-view','growth-ar-render-image','LOD silhouette',view.candidate]],current))return;
        lodSeen.add(angle);if(lodViews.every(value=>lodSeen.has(value)))arInspectedId=comparison.derivativeId;
        stageVisible=true;renderEvidence(currentStage.evidence);
        status('growth-review-status','Master and LOD render loaded from verified artifacts.');
        status('growth-ar-status',lodSeen.size+' of '+lodViews.length+' view pairs loaded.');
        return;
      }
      const [stageValue, matureValue] = await Promise.all([
        api.growthRead(currentJob.jobId, currentStage.key,Boolean(comparison)),
        comparison?api.growthArRead(currentJob.jobId,currentStage.key,comparison.derivativeId):flowering?api.plantReadVersion(currentJob.assetId,currentJob.sourceVersionId):api.growthRead(currentJob.jobId, 'mature')
      ]);
      if (current !== epoch || !active) return;
      currentStage.appearanceReviewStale=stageValue.appearanceReviewStale;
      if(comparison){
        if(!stageValue.preview||!matureValue.preview)throw new Error('Both rendered previews are required. Regenerate the master if its preview is missing.');
        const pairs=[['growth-stage-view','growth-ar-master-image','Rendered GLB master',stageValue.preview],['growth-mature-view','growth-ar-render-image','Rendered USDZ derivative',matureValue.preview]];
        if(!await showRenderedPair(pairs,current))return;
        if(comparison.recipe===LOD_RECIPE){lodSeen.add('native');if(lodViews.every(value=>lodSeen.has(value)))arInspectedId=comparison.derivativeId;status('growth-ar-status',lodSeen.size+' of '+lodViews.length+' view pairs loaded.');}
        else arInspectedId=comparison.derivativeId;
        stageVisible=true;
        renderEvidence(stageValue.evidence||currentStage.evidence);
        status('growth-review-status','Master and AR render loaded from verified artifacts.');
        return;
      }
      if (flowering && matureValue.version?.sha256 !== currentJob.sourceSha256) throw new Error('Flowering source version changed. Regenerate the growth set.');
      const results = await Promise.allSettled([parse(stageValue.bytes), parse(matureValue.bytes)]);
      const models = results.map(result => result.status === 'fulfilled' ? result.value.scene : null);
      if (current !== epoch || !active) { models.forEach(disposeObject); return; }
      const failure = results.find(result => result.status === 'rejected');
      if (failure) {
        models.forEach(disposeObject);
        throw failure.reason;
      }
      const matureBox = new THREE.Box3().setFromObject(models[1]);
      const span = matureBox.getSize(new THREE.Vector3()).length();
      if (matureBox.isEmpty() || !Number.isFinite(span) || span <= 0) {
        models.forEach(disposeObject);
        throw new Error('Mature model has no visible bounds.');
      }
      // Both models use the mature view center and scale, so smaller stages
      // remain visually smaller with the same grounded origin.
      const center = matureBox.getCenter(new THREE.Vector3());
      const stageBox = new THREE.Box3().setFromObject(models[0]);
      const useSharedScale = sameScale && !flowering;
      const stageSpan = useSharedScale ? span : stageBox.getSize(new THREE.Vector3()).length();
      const stageCenter = useSharedScale ? center.clone() : stageBox.getCenter(new THREE.Vector3());
      if (stageBox.isEmpty() || !Number.isFinite(stageSpan) || stageSpan <= 0) {
        models.forEach(disposeObject);
        throw new Error('Growth stage has no visible bounds.');
      }
      try {
        panes.push(pairedModelPane($('growth-stage-view'), models[0], stageCenter, stageSpan, false));
        panes.push(pairedModelPane($('growth-mature-view'), models[1], center.clone(), span, false));
        panes[0].viewSpan=stageSpan; panes[1].viewSpan=span;
        linkCameras();
        stageVisible = true;
      } catch (error) {
        models.slice(panes.length).forEach(disposeObject);
        throw error;
      }
      renderEvidence(stageValue.evidence || currentStage.evidence);
      status('growth-review-status', decisionLabel(currentStage) + '. Inspect the shape from multiple angles before deciding.');
    } catch (error) {
      if (current !== epoch || !active) return;
      clearViews();
      emptyPreview('Preview unavailable.');
      status('growth-review-status', error.message);
    } finally {
      if (active) setControls();
    }
  }

  function renderJob() {
    status('growth-name', job?.plantName || assetName(asset()));
    status('growth-stage-label', job ? stageCaption() : 'Selected stage');
    status('growth-export-status', '');
    photoComparing=false;reviewedPhotoReady=null;appearanceChoice=null;
    renderTimeline();
    renderEvidence(stage()?.evidence);
    renderPhotos();
    renderMetalChoices();
    refreshAr();
    refreshVisual();
    return showModels();
  }

  function selectJob() {
    floweringReference=false;
    const source=asset();
    showCultivarObservations($('growth-cultivar-observations'),source,url=>api.openExternal(url));
    if (componentAssetId !== source?.assetId) {
      componentAssetId=source?.assetId;
      $('growth-component').checked=Boolean(source?.growthComponentProfile);
    }
    if(!source?.growthComponentProfile)$('growth-component').checked=false;
    const oldAnchor=$('growth-young-source').value;
    const candidates=assets.filter(item=>supported(item)&&source&&item.assetId!==source.assetId&&item.catalogAssetId!==source.catalogAssetId&&item.catalogRecordId===source.catalogRecordId&&item.botanicalName===source.botanicalName&&item.cultivar===source.cultivar);
    $('growth-young-source').replaceChildren(new Option('Young source (optional)',''),...candidates.map(item=>new Option([item.name,item.catalogAssetId].filter(Boolean).join(' · '),item.assetId)));
    if(candidates.some(item=>item.assetId===oldAnchor))$('growth-young-source').value=oldAnchor;
    const matching = jobs.filter(item => item.assetId === selectedAsset);
    $('growth-job').replaceChildren(new Option('Saved growth set', ''), ...matching.map((item, index) =>
      new Option((item.createdAt ? new Date(item.createdAt).toLocaleString() : 'Growth set ' + (index + 1))+(item.sourceAnchors?.length?' · two sources':'')+(item.stages?.some(s=>s.evidence?.componentMorphology?.growthScenario==='seed-grown-iris')?' · Seed-grown iris':'')+(item.photoReferences?' · Photos':''), item.jobId)));
    job = matching.find(item => item.jobId === job?.jobId) || matching[0] || null;
    $('growth-job').value = job?.jobId || '';
    stageKey = job?.stages?.some(item => item.key === stageKey) ? stageKey : job?.stages?.[0]?.key || 'atPlanting';
    const item = asset();
    status('growth-status', !item ? 'Import a managed catalog GLB to begin.' :
      !supported(item) ? 'A catalog GLB is required. Import the corresponding model from Catalog.' :
      !eligible(item) ? 'Catalog growth estimates are unavailable for this imported model. Reimport the catalog asset to refresh stage data.' :
      job ? 'Saved growth set · ' + plural(job.stages.length, 'stage') + (job.evidence?.sourceAnchors ? ' · assigned source ages unverified' : '') : 'Catalog growth estimates available. Generate stages to begin.');
    return renderJob();
  }

  async function refresh() {
    if (!active || busy) return;
    busy = true;
    setControls();
    try {
      [assets, jobs] = await Promise.all([api.plantList(), api.growthList()]);
      if (!active) return;
      const models = assets.filter(item => item.kind === 'model3d' && !item.unavailable);
      $('growth-asset').replaceChildren(new Option('Select a managed GLB', ''), ...models.map(item =>
        new Option(variantName(item) + (eligible(item) ? '' : ' · Growth unavailable'), item.assetId)));
      if (!models.some(item => item.assetId === selectedAsset)) {
        pendingPhotos = null;
        selectedPhoto = '';
        $('growth-observed-photos').open = false;
        selectedAsset = models.find(eligible)?.assetId || models[0]?.assetId || '';
      }
      $('growth-asset').value = selectedAsset;
      await selectJob();
    } catch (error) {
      if (active) status('growth-status', error.message);
    } finally {
      busy = false;
      if (active) setControls();
    }
  }

  $('growth-refresh').onclick = refresh;
  $('growth-young-source').onchange = setControls;
  $('growth-component').onchange = setControls;
  $('growth-asset').onchange = () => {
    $('growth-component').checked=false;
    $('growth-seed').checked=false;
    pendingPhotos=null;
    $('growth-observed-photos').open=false;
    selectedPhoto='';
    selectedAsset = $('growth-asset').value;
    job = null;
    stageKey = 'atPlanting';
    selectJob();
  };
  $('growth-photos-import').onclick = async () => {
    if (busy || !eligible(asset())) return;
    busy=true;
    setControls();
    try {
      const importingAsset = selectedAsset;
      const result=await api.growthImportPhotos(importingAsset);
      if (active && selectedAsset === importingAsset && !result?.canceled) {
        pendingPhotos=result;
        $('growth-observed-photos').open=true;
        renderPhotos();
      }
    } catch(error) {status('growth-photos-status',error.message);}
    finally {busy=false;setControls();}
  };
  $('growth-observed-photos').ontoggle = () => {
    if ($('growth-observed-photos').open && !$('growth-observed-list').childElementCount && !$('growth-context-list').childElementCount) renderPhotos();
  };
  $('growth-photos-clear').onclick = () => {pendingPhotos=null;renderPhotos();setControls();};
  $('growth-photo-choice').onchange = () => {selectedPhoto=$('growth-photo-choice').value;renderPhotos();resetAppearanceChoice();if(photoComparing)showModels();else setControls();};
  $('growth-metal-baseline').onchange=()=>{$('growth-metal-results').replaceChildren();status('growth-metal-status','Choose Measure overdraw to analyze this comparison.');setControls();};
  $('growth-metal-run').onclick=async()=>{
    if(busy||!job||!stageVisible||!$('growth-metal-baseline').value)return;
    busy=true;setControls();status('growth-metal-status','Measuring three paired views locally…');
    $('growth-metal-results').replaceChildren();
    try{
      const result=await api.growthAnalyzeMetal($('growth-metal-baseline').value,job.jobId,stageKey);
      const a=result.metrics.baseline,b=result.metrics.candidate;
      const list=$('growth-metal-results');
      for(const [label,key] of [['Triangles','triangles'],['Projected fragments','submittedFragments'],['Alpha rejected','alphaRejected'],['GPU pass (ms)','gpuMedianMs']]){
        const term=document.createElement('dt');term.textContent=label;
        const value=document.createElement('dd');value.textContent=`${display(a[key])} → ${display(b[key])}`;list.append(term,value);
      }
      status('growth-metal-status',`${result.device} · offline projection proxy; actual phone FPS remains unmeasured.`);
    }catch(error){status('growth-metal-status',error.message);}
    finally{busy=false;setControls();}
  };
  for(const id of ['growth-capture-rights','growth-capture-specimen','growth-capture-age','growth-capture-years','growth-capture-notes'])$(id).addEventListener('input',setControls);
  $('growth-capture-choose').onclick=async()=>{
    if(busy||!captureAvailable)return;
    busy=true;setControls();
    try{
      const result=await api.captureChooseInput();
      if(!result.canceled){captureInput=result;captureJob=null;$('growth-capture-rights').value='';$('growth-capture-specimen').checked=false;$('growth-capture-age').value='appearance-only';$('growth-capture-years').value='';$('growth-capture-notes').value='';status('growth-capture-selection',`${plural(result.count,'photo')} selected.`);status('growth-capture-status','');}
    }catch(error){status('growth-capture-status',error.message);}
    finally{busy=false;setControls();}
  };
  $('growth-capture-run').onclick=async()=>{
    if(busy||!captureInput)return;
    const convention=$('growth-capture-age').value;
    const provenance={rights:$('growth-capture-rights').value,sameSpecimen:$('growth-capture-specimen').checked,ageConvention:convention,ageYears:convention==='appearance-only'?null:Number($('growth-capture-years').value),notes:$('growth-capture-notes').value.trim()};
    busy=true;captureActive=true;captureJob=null;setControls();status('growth-capture-status','Preparing local Object Capture…');
    const poll=setInterval(async()=>{
      try{const state=await api.captureStatus();if(captureActive){$('growth-capture-progress').value=Math.max(0,Math.min(1,state.progress||0));status('growth-capture-status',state.message||'Reconstructing…');}}catch{}
    },850);
    try{
      const result=await api.captureRun(captureInput.path,provenance);
      if(result.receipt?.validation?.status==='verified-structure'){
        captureJob=result.jobId;status('growth-capture-status',`USDZ proposal saved to ${result.usdzPath}. Inspect the whole specimen before considering an asset change.`);
      }else status('growth-capture-status','Reconstruction produced a diagnostic artifact but ARKit structure validation failed. No review-ready proposal.');
    }catch(error){status('growth-capture-status',error.message);}
    finally{clearInterval(poll);captureActive=false;busy=false;setControls();}
  };
  $('growth-capture-cancel').onclick=()=>api.captureCancel().catch(error=>status('growth-capture-status',error.message));
  $('growth-capture-reveal').onclick=()=>{if(captureJob)api.captureReveal(captureJob).catch(error=>status('growth-capture-status',error.message));};
  for(const id of ['growth-fit-rights','growth-fit-notes'])$(id).addEventListener('input',setControls);
  $('growth-fit-choose').onclick=async()=>{
    if(busy||!fitAvailable)return;
    busy=true;setControls();
    try{const result=await api.growthFitChooseInput();if(!result.canceled){fitInput=result;fitJob=null;clearFitPreview();$('growth-fit-rights').value='';$('growth-fit-notes').value='';status('growth-fit-selection',result.sourceName||'Prepared reference bundle selected.');status('growth-fit-status','');}}catch(error){status('growth-fit-status',error.message);}finally{busy=false;setControls();}
  };
  $('growth-fit-run').onclick=async()=>{
    if(busy||!fitInput)return;
    busy=true;fitActive=true;fitJob=null;clearFitPreview();setControls();status('growth-fit-status','Fitting the local source outline…');
    const poll=setInterval(async()=>{try{const state=await api.growthFitStatus();if(fitActive)status('growth-fit-status',state.message||'Fitting…');}catch{}},850);
    try{
      const result=await api.growthFitRun(fitInput.path,{rights:$('growth-fit-rights').value,notes:$('growth-fit-notes').value.trim(),referenceSha256:fitInput.referenceSha256});
      fitJob=result.jobId;
      const before=result.receipt?.measured?.['prior-source.png']?.meanWidthMAE,after=result.receipt?.measured?.['fitted.png']?.meanWidthMAE;
      const detail=Number.isFinite(before)&&Number.isFinite(after)?`Measured outline error ${display(before)} → ${display(after)}. `:'';
      status('growth-fit-status',`${detail}Standalone fitted model saved to ${result.glbPath}. Inspect foliage and identity before considering a catalog change.`);
      await showFitPreview(fitJob);
    }catch(error){status('growth-fit-status',error.message);}
    finally{clearInterval(poll);fitActive=false;busy=false;setControls();}
  };
  $('growth-fit-cancel').onclick=()=>api.growthFitCancel().catch(error=>status('growth-fit-status',error.message));
  $('growth-fit-reveal').onclick=()=>{if(fitJob)api.growthFitReveal(fitJob).catch(error=>status('growth-fit-status',error.message));};
  $('growth-job').onchange = () => {
    floweringReference=false;
    job = jobs.find(item => item.jobId === $('growth-job').value) || null;
    selectedPhoto='';
    stageKey = 'atPlanting';
    renderJob();
  };
  $('growth-generate').onclick = async () => {
    if (busy || !eligible(asset())) return;
    busy = true;
    setControls();
    status('growth-status', 'Generating catalog-based stages locally…');
    try {
      const photoManifest=pendingPhotos ? {id:pendingPhotos.id,manifestSha256:pendingPhotos.manifestSha256} : null;
      const generated = await api.growthGenerate(selectedAsset,$('growth-young-source').value || null,$('growth-component').checked,photoManifest,$('growth-seed').checked);
      pendingPhotos=null;
      jobs = [generated, ...jobs.filter(item => item.jobId !== generated.jobId)];
      job = generated;
      stageKey = 'atPlanting';
      if (active) await selectJob();
    } catch (error) {
      if (active) status('growth-status', error.message);
    } finally {
      busy = false;
      if (active) setControls();
    }
  };

  async function review(decision) {
    if (busy || !stageVisible || !stage() || (decision==='approve' && !appearanceReady())) return;
    busy = true;
    setControls();
    try {
      const updated = await api.growthReview(job.jobId, stageKey, decision);
      jobs = jobs.map(item => item.jobId === updated.jobId ? updated : item);
      job = updated;
      if (active) {
        renderTimeline();
        status('growth-review-status', decisionLabel(stage()) + '. Decision saved.');
        const wasComparing=arComparing||visualComparing;
        refreshAr();refreshVisual();
        if(wasComparing)showModels();
      }
    } catch (error) {
      if (active) status('growth-review-status', error.message);
    } finally {
      busy = false;
      if (active) setControls();
    }
  }

  $('growth-approve').onclick = () => review('approve');
  $('growth-reject').onclick = () => review('reject');
  $('growth-prototype').onclick = async () => {
    if (busy || !job?.stages?.length) return;
    busy = true;
    setControls();
    status('growth-prototype-status','Building and verifying the research package…');
    try {
      const result = await api.growthPrototype(job.jobId);
      if (!active) return;
      const mib = n => (n / 1048576).toFixed(2) + ' MiB';
      status('growth-prototype-status', result.representationCount + ' exact representations verified. ' +
        mib(result.stats.rawBytes) + ' originals · ' + mib(result.stats.totalBytes) + ' package. Research only. ' + result.directory);
    } catch (error) {
      if (active) status('growth-prototype-status',error.message);
    } finally {
      busy = false;
      if (active) setControls();
    }
  };
  $('growth-export').onclick = async () => {
    if (busy || !stageVisible || !masterApproved()) return;
    busy = true;
    setControls();
    status('growth-export-status', 'Exporting approved stage…');
    try {
      const result = await api.growthExport(job.jobId, stageKey);
      if (!active) return;
      const value = result?.path || result?.directory || result?.destination || result?.paths;
      const paths = Array.isArray(value) ? value.map(item => typeof item === 'string' ? item : item?.path).filter(Boolean).join(' • ') : value;
      status('growth-export-status', result?.canceled || result?.cancelled ? 'Export canceled.' :
        result?.arStatus === 'failed' ? 'GLB exported to ' + paths + '. AR conversion failed: ' + (result.arError || 'See receipt.') :
        paths ? 'Exported to ' + paths : 'Approved stage exported.');
    } catch (error) {
      if (active) status('growth-export-status', error.message);
    } finally {
      busy = false;
      if (active) setControls();
    }
  };
  $('growth-flowering-reference').onclick = () => {
    if (!floweringReferenceAvailable() || busy || !stageVisible || arComparing || visualComparing || photoComparing) return;
    floweringReference=!floweringReference;
    showModels();
  };
  $('growth-scale').onclick = () => {
    if (!stageVisible) return;
    if(arComparing||visualComparing||photoComparing){renderLight=!renderLight;updateComparisonBackground();return;}
    sameScale=!sameScale;
    $('growth-scale').setAttribute('aria-pressed',String(sameScale));
    $('growth-scale').textContent=sameScale?'Fit each':'Same scale';
    status('growth-camera-note',sameScale?sharedScaleNote():'Both stages are fitted for detail. Drag to rotate, scroll to zoom.');
    showModels();
  };
  $('growth-reset-view').onclick = () => {
    if (stageVisible) showModels();
  };

  return {
    show() {
      active = true;
      if(typeof api.captureCapabilities==='function')api.captureCapabilities().then(value=>{captureAvailable=value.supportedPlatform;setControls();if(!captureAvailable)status('growth-capture-status','Object Capture requires a supported Apple Silicon Mac.');}).catch(error=>status('growth-capture-status',error.message));
      if(typeof api.growthFitCapabilities==='function')api.growthFitCapabilities().then(value=>{fitAvailable=value.available;setControls();if(!fitAvailable)status('growth-fit-status','The local MLX Python and Blender are required.');}).catch(error=>status('growth-fit-status',error.message));
      if(fitJob)showFitPreview(fitJob).catch(error=>status('growth-fit-status',error.message));
      if (busy) {
        renderJob();
        setControls();
        return;
      }
      refresh();
    },
    hide() {
      active = false;
      arEpoch++;visualEpoch++;
      arComparing=false;visualComparing=false;photoComparing=false;
      clearViews();
      clearPhotoViews();
      clearFitPreview();
    }
  };
}
