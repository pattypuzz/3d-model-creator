import * as THREE from 'three';
import { parse, pairedModelPane, disposeObject } from './plant.js';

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
const decisionLabel = stage => approved(stage) ? 'Approved' : rejected(stage) ? 'Rejected' : 'Needs review';

export function createGrowthController(api) {
  let active = false;
  let assets = [];
  let jobs = [];
  let selectedAsset = '';
  let job = null;
  let stageKey = 'atPlanting';
  let epoch = 0;
  let busy = false;
  let stageVisible = false;
  let panes = [];
  let sync = false;
  let sameScale = false;
  let pendingPhotos = null;
  let photoEpoch = 0;
  let photoUrls = [];
  let selectedPhoto = '';

  const stage = () => job?.stages?.find(item => item.key === stageKey);
  const asset = () => assets.find(item => item.assetId === selectedAsset);
  const supported = item => item?.kind === 'model3d' && !item.unavailable && item.catalogRecordId && item.provenance?.license === 'owned' &&
    item.versions?.some(version => version.versionId === item.acceptedVersionId && version.fileName.endsWith('.glb'));
  const growthPresent = item => item?.growth || item?.catalogGrowth;
  const eligible = item => supported(item) && Boolean(growthPresent(item));
  const assetName = item => item?.plantName || item?.name || 'Plant';
  const variantName = item => item ? [assetName(item),item.name,item.catalogAssetId].filter(Boolean).join(' · ') : 'Plant';
  const stageCaption = () => caption(stageKey);

  function clearViews() {
    epoch++;
    stageVisible = false;
    for (const pane of panes) pane.dispose();
    panes = [];
    for (const id of ['growth-stage-view', 'growth-mature-view']) $(id).replaceChildren();
  }

  function setControls() {
    $('growth-refresh').disabled = busy;
    $('growth-asset').disabled = busy;
    $('growth-job').disabled = busy || !jobs.some(item => item.assetId === selectedAsset);
    $('growth-young-source').disabled = busy || $('growth-young-source').options.length<2 || $('growth-component').checked;
    $('growth-component-label').hidden = !asset()?.growthComponentProfile;
    $('growth-component').disabled = busy || Boolean($('growth-young-source').value);
    const seedAvailable = asset()?.growthComponentProfile === 'douglas-iris' && $('growth-component').checked;
    $('growth-seed-label').hidden = !seedAvailable;
    $('growth-seed').disabled = busy || !seedAvailable;
    if (!seedAvailable) $('growth-seed').checked = false;
    $('growth-photos-import').disabled = busy || !eligible(asset());
    $('growth-photos-clear').hidden = !pendingPhotos;
    $('growth-photos-clear').disabled = busy;
    $('growth-generate').disabled = busy || !eligible(asset());
    $('growth-reset-view').disabled = !stageVisible;
    $('growth-scale').disabled = !stageVisible;
    $('growth-approve').disabled = busy || !stageVisible || approved(stage());
    $('growth-reject').disabled = busy || !stageVisible || rejected(stage());
    $('growth-export').disabled = busy || !stageVisible || !approved(stage());
    for (const button of $('growth-timeline').querySelectorAll('button')) button.disabled = busy || !button.dataset.available;
  }

  function clearPhotoViews() {
    photoEpoch++;
    for (const url of photoUrls) URL.revokeObjectURL(url);
    photoUrls = [];
    $('growth-photos-list').replaceChildren();
  }

  function renderPhotos() {
    clearPhotoViews();
    const current = photoEpoch;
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
    picker.hidden=ordered.length<2;
    for (const record of [selected]) {
      const card = document.createElement('article');
      card.className = 'growth-photo';
      const image = document.createElement('img');
      image.alt = `Reference photograph of ${record.taxon.scientificName}`;
      const detail = document.createElement('div');
      const title = document.createElement('h4');
      title.textContent = record.taxon.scientificName + (record.taxon.cultivar ? ' · ' + record.taxon.cultivar : '');
      const match = document.createElement('p');
      const observations = assigned.filter(item=>item.sha256===record.sha256);
      match.textContent = record.taxonScope==='species-context-only' || !record.exactTaxonMatch ? 'Species context · cultivar identity unverified' : observations.some(item=>item.match==='exact-landscape-age') ? 'Documented elapsed landscape age' : 'Appearance context · stage age unverified';
      const attribution = document.createElement('p');
      attribution.className = 'muted';
      attribution.textContent = `${record.attribution} · ${record.license}` + (record.usage==='private-visual-review-only' ? ' · private review only' : '');
      const evidence = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Photo evidence and source';
      evidence.append(summary);
      for (const observation of record.observations) {
        const line = document.createElement('p');
        line.textContent = `${observation.label} · ${observation.convention} · ${observation.context}`;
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
      api.growthReadPhoto(job.jobId,record.sha256).then(value=>{
        if (current!==photoEpoch || !active) return;
        const bytes = value.bytes?.data || value.bytes;
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:value.mimeType}));
        photoUrls.push(url);
        image.src = url;
      }).catch(error=>{
        if (current===photoEpoch && active) image.alt = `Reference unavailable: ${error.message}`;
      });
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
      detail.textContent = entry ? decisionLabel(entry) : 'Unavailable';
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
    append('Growth scenario', evidence.componentMorphology?.growthScenario === 'seed-grown-iris' ? 'Seed-grown iris · pre-flowering early stages' : null);
    append('Scenario evidence', evidence.componentMorphology?.scenarioBasis, true);
    append('Stage source', evidence.ageSource?.sourceName);
    append('Assigned age source', evidence.ageSource ? evidence.ageSource.role + ' · age unverified' : null);
    append('Scale review', evidence.scaleReview);
    append('Source stem parts retained', evidence.componentMorphology?.retainedStemSegments);
    append('Inferred flowering groups', evidence.componentMorphology?.retainedInferredFlowerGroups);
    append('Source scale: height', evidence.transformation?.heightScale, true);
    append('Source scale: spread', evidence.transformation?.spreadScale, true);
    const target = evidence.target || evidence.catalogStage || evidence.stage || evidence;
    append('Height estimate (ft)', target.heightFt ?? target.estimatedHeightFt);
    append('Spread estimate (ft)', target.spreadFt ?? target.estimatedSpreadFt);
    append('Growth form', target.form);
    append('Canopy density', target.canopyDensity);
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
    append('Source', asset()?.growthSource && typeof asset().growthSource === 'string' ? asset().growthSource : 'Catalog projection', true);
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

  async function showModels() {
    clearViews();
    const current = epoch;
    const currentJob = job;
    const currentStage = stage();
    if (!currentJob || !currentStage) {
      emptyPreview('Generate growth stages to view the models.');
      status('growth-review-status','Select a generated stage to review.');
      setControls();
      return;
    }
    status('growth-review-status', 'Loading verified growth stage…');
    setControls();

    try {
      const [stageValue, matureValue] = await Promise.all([
        api.growthRead(currentJob.jobId, currentStage.key),
        api.growthRead(currentJob.jobId, 'mature')
      ]);
      if (current !== epoch || !active) return;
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
      const stageSpan = sameScale ? span : stageBox.getSize(new THREE.Vector3()).length();
      const stageCenter = sameScale ? center.clone() : stageBox.getCenter(new THREE.Vector3());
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
    renderTimeline();
    renderEvidence(stage()?.evidence);
    renderPhotos();
    return showModels();
  }

  function selectJob() {
    const source=asset();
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
      if (!models.some(item => item.assetId === selectedAsset)) selectedAsset = models.find(eligible)?.assetId || models[0]?.assetId || '';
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
      const result=await api.growthImportPhotos(selectedAsset);
      if (!result?.canceled) {
        pendingPhotos=result;
        renderPhotos();
      }
    } catch(error) {status('growth-photos-status',error.message);}
    finally {busy=false;setControls();}
  };
  $('growth-photos-clear').onclick = () => {pendingPhotos=null;renderPhotos();setControls();};
  $('growth-photo-choice').onchange = () => {selectedPhoto=$('growth-photo-choice').value;renderPhotos();};
  $('growth-job').onchange = () => {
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
    if (busy || !stageVisible || !stage()) return;
    busy = true;
    setControls();
    try {
      const updated = await api.growthReview(job.jobId, stageKey, decision);
      jobs = jobs.map(item => item.jobId === updated.jobId ? updated : item);
      job = updated;
      if (active) {
        renderTimeline();
        status('growth-review-status', decisionLabel(stage()) + '. Decision saved.');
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
  $('growth-export').onclick = async () => {
    if (busy || !stageVisible || !approved(stage())) return;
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
  $('growth-scale').onclick = () => {
    if (!stageVisible) return;
    sameScale=!sameScale;
    $('growth-scale').setAttribute('aria-pressed',String(sameScale));
    $('growth-scale').textContent=sameScale?'Fit each':'Same scale';
    status('growth-camera-note',sameScale?'True relative size at the same camera scale. Drag to orbit both.':'Both stages are fitted for detail. Drag to rotate, scroll to zoom.');
    showModels();
  };
  $('growth-reset-view').onclick = () => {
    if (stageVisible) showModels();
  };

  return {
    show() {
      active = true;
      if (busy) {
        renderJob();
        setControls();
        return;
      }
      refresh();
    },
    hide() {
      active = false;
      clearViews();
      clearPhotoViews();
    }
  };
}
