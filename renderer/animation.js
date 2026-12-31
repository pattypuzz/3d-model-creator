import * as THREE from 'three';
import { showIdentityReview } from './asset-identity.js';
import { parse, pairedModelPane, disposeObject } from './plant.js';

const $ = id => document.getElementById(id);
const modes = {
  wind: 'Preview repeating movement from a grounded plant.',
  growth: 'Preview an illustrative change in plant size or form.',
  season: 'Preview leaf shedding, spring regrowth and optional seasonal colors.',
  flower: 'Preview staggered bud and floret-card opening.'
};

export function createAnimationController(api) {
  let assets = [];
  let jobs = [];
  let job = null;
  let pane = null;
  let mixer = null;
  let clip = null;
  let action = null;
  let seasonalColor = null;
  let playing = false;
  let active = false;
  let busy = false;
  let viewed = false;
  let epoch = 0;
  let frame = 0;
  let previousTime = 0;
  const status = (id, value) => { $(id).textContent = value; };
  const errorMessage = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  const approved = () => ['approve', 'approved'].includes(job?.decision);
  const rejected = () => ['reject', 'rejected'].includes(job?.decision);
  const availableUSDZ = () => ['validated', 'qa-verified'].includes(job?.usdzStatus);
  function sync() {
    showIdentityReview($('animation-identity-review'),assets.find(item=>item.assetId===$('animation-asset').value));
    $('animation-asset').disabled = busy;
    $('animation-mode').disabled = busy;
    $('animation-job').disabled = busy || !jobs.length;
    $('animation-generate').disabled = busy || !$('animation-asset').value;
    $('animation-play').disabled = !clip;
    $('animation-scrub').disabled = !clip;
    $('animation-approve').disabled = busy || !clip || !viewed || approved() || rejected();
    $('animation-reject').disabled = busy || !clip || !viewed || approved() || rejected();
    $('animation-glb').disabled = busy || !clip || !approved();
    $('animation-usdz').disabled = busy || !clip || !approved() || !availableUSDZ();
    status('animation-review-status', approved() ? 'Approved locally.' : rejected() ? 'Original retained.' : viewed ? 'Candidate inspected. Save your decision.' : 'Inspect the animation before deciding.');
    status('animation-usdz-status', job ? `Native USDZ: ${job.usdzStatus || 'unavailable'}${job.usdzError ? ' — ' + job.usdzError : ''}` : 'Native USDZ availability pending.');
    const evidence = job?.evidence;
    const fields = [
      job ? `${job.duration} seconds · ${Math.round(job.intensity * 100)}% intensity` : '',
      evidence?.channels ? `${evidence.channels} verified animation channels` : '',
      job ? 'Original asset retained.' : '',
    ].filter(Boolean);
    status('animation-evidence-summary', fields.length ? fields.join(' · ') : 'Generate a candidate to see its verification results.');
    status('animation-evidence', evidence ? JSON.stringify(evidence, null, 2) : 'No receipt yet.');
  }

  function stop() {
    playing = false;
    cancelAnimationFrame(frame);
    frame = 0;
    status('animation-play', 'Play');
  }

  function clear() {
    stop();
    epoch++;
    viewed = false;
    mixer?.stopAllAction();
    pane?.dispose();
    pane = mixer = clip = action = null;
    seasonalColor = null;
    $('animation-preview').replaceChildren();
    $('animation-scrub').value = 0;
    status('animation-time', '0.00 s');
    sync();
  }

  function applySeasonColor(time) {
    if (!seasonalColor) return;
    const {timesSeconds,materials}=seasonalColor;
    if(timesSeconds.length<2)return;
    let i=timesSeconds.findIndex(t=>t>=time);
    if(i<=0)i=i===0?1:timesSeconds.length-1;
    const a=timesSeconds[i-1],b=timesSeconds[i],fraction=Math.max(0,Math.min(1,(time-a)/(b-a)));
    for(const {instances,factors} of materials){
      const value=factors[i].map((v,k)=>factors[i-1][k]+(v-factors[i-1][k])*fraction);
      for(const material of instances){
        material.color?.setRGB(value[0],value[1],value[2]);
        material.opacity=value[3];
      }
    }
  }

  function scrub(time) {
    if (!clip || !mixer) return;
    action.reset().play();
    mixer.setTime(Math.min(time, job?.mode === 'growth' ? clip.duration : Math.max(0, clip.duration - 0.000001)));
    applySeasonColor(time);
    $('animation-scrub').value = time;
    status('animation-time', time.toFixed(2) + ' s');
    pane.draw();
  }

  function tick(now) {
    if (!playing || !active) return;
    const interval = Math.min((now - previousTime) / 1000, 0.1);
    previousTime = now;
    mixer.update(interval);
    const t = job?.mode === 'growth' ? Math.min(mixer.time, clip.duration) : mixer.time % clip.duration;
    applySeasonColor(t);
    $('animation-scrub').value = t;
    status('animation-time', t.toFixed(2) + ' s');
    if (!viewed && t > 0.05) {
      viewed = true;
      sync();
    }
    pane.draw();
    if (job?.mode === 'growth' && t >= clip.duration) stop();
    else frame = requestAnimationFrame(tick);
  }

  function resetFeedback() {
    status('animation-generation-status', '');
    status('animation-export-status', '');
    $('animation-evidence').closest('details').open = false;
  }

  async function read(id) {
    resetFeedback();
    clear();
    job = null;
    const request = epoch;
    status('animation-preview-label', 'Loading animation…');
    try {
      const result = await api.animationRead(id);
      if (!active || epoch !== request) return;
      const gltf = await parse(result.bytes);
      if (!active || epoch !== request) {
        disposeObject(gltf.scene);
        return;
      }
      job = result.job;
      const model = gltf.scene;
      clip = gltf.animations[0];
      const color=gltf.parser?.json?.animations?.[0]?.extras?.iscapeSeasonColor;
      if(color?.materials?.length && Array.isArray(color.timesSeconds)){
        const sceneMaterials=new Set();
        model.traverse(node=>{
          for(const material of (Array.isArray(node.material)?node.material:[node.material])){
            if(material?.isMaterial)sceneMaterials.add(material);
          }
        });
        seasonalColor={timesSeconds:color.timesSeconds,materials:color.materials.map(entry=>{
          const instances=[...sceneMaterials].filter(material=>gltf.parser.associations.get(material)?.materials===entry.materialIndex);
          if(!instances.length)throw new Error('Seasonal preview could not identify its animated foliage material.');
          return {factors:entry.factors,instances};
        })};
      }
      const box = new THREE.Box3();
      if (clip && clip.duration > 0) {
        mixer = new THREE.AnimationMixer(model);
        action = mixer.clipAction(clip);
        if (job.mode === 'growth') {
          action.setLoop(THREE.LoopOnce, 1);
          action.clampWhenFinished = true;
        }
        action.play();
        for (const sample of [0, clip.duration * 0.5, clip.duration - 0.000001]) {
          action.reset().play();
          mixer.setTime(sample);
          model.updateMatrixWorld(true);
          box.union(new THREE.Box3().setFromObject(model, true));
        }
        action.reset().play();
        mixer.setTime(0);
      } else {
        clip = null;
        box.setFromObject(model);
      }
      const center = box.getCenter(new THREE.Vector3());
      const span = Math.max(...box.getSize(new THREE.Vector3()).toArray()) || 1;
      // A separate wrapper keeps the animation root's authored transform intact while framing.
      const wrapper = new THREE.Group();
      wrapper.add(model);
      pane = pairedModelPane($('animation-preview'), wrapper, center, span, false);
      if (clip) {
        $('animation-scrub').max = clip.duration;
        scrub(0);
      }
      status('animation-preview-label', clip ? `${job.mode} · ${clip.duration.toFixed(2)} s` : 'No playable animation clip');
    } catch (error) {
      if (active && request === epoch) status('animation-preview-label', errorMessage(error));
    }
    sync();
  }

  async function loadJobs(preferred) {
    resetFeedback();
    clear();
    job = null;
    jobs = [];
    const selectedAsset = $('animation-asset').value;
    const request = epoch;
    status('animation-preview-label', 'Select a saved animation');
    const list = selectedAsset ? await api.animationList(selectedAsset) : [];
    if (!active || epoch !== request) return;
    jobs = list || [];
    $('animation-job').replaceChildren(new Option('Choose a saved candidate', ''), ...jobs.map(item =>
      new Option(`${item.mode} · ${item.duration}s · ${item.decision || 'Needs review'}`, item.jobId)));
    const chosen = jobs.find(item => item.jobId === preferred) || jobs[0];
    if (chosen) {
      $('animation-job').value = chosen.jobId;
      await read(chosen.jobId);
    }
    sync();
  }

  async function refresh() {
    try {
      const selected = $('animation-asset').value;
      const list = await api.plantList();
      if (!active) return;
      assets = list.filter(item => item.kind === 'model3d' && !item.unavailable);
      $('animation-asset').replaceChildren(new Option('Select a managed GLB', ''), ...assets.map(item =>
        new Option([item.plantName || item.name, item.catalogAssetId].filter(Boolean).join(' · '), item.assetId)));
      $('animation-asset').value = assets.some(item => item.assetId === selected) ? selected : assets[0]?.assetId || '';
      await loadJobs(job?.jobId);
    } catch (error) {
      status('animation-generation-status', errorMessage(error));
    }
  }

  async function run(operation, preferred = false) {
    busy = true;
    sync();
    try {
      const result = await operation();
      if (active && preferred) await loadJobs(result?.jobId || result?.job?.jobId || job?.jobId);
      return result;
    } catch (error) {
      if (active) status('animation-generation-status', errorMessage(error));
    } finally {
      busy = false;
      sync();
    }
  }

  $('animation-refresh').onclick = refresh;
  $('animation-asset').onchange = () => loadJobs().catch(error => status('animation-generation-status', errorMessage(error)));
  $('animation-job').onchange = () => {
    if ($('animation-job').value) read($('animation-job').value);
    else {
      resetFeedback();
      job = null;
      clear();
      status('animation-preview-label', 'Select a saved animation');
    }
  };
  $('animation-mode').onchange = () => {
    const mode = $('animation-mode').value;
    status('animation-mode-help', modes[mode]);
    $('animation-autumn-label').hidden = mode !== 'season';
  };
  $('animation-mode').onchange();
  $('animation-intensity').oninput = () => status('animation-intensity-value', Math.round(Number($('animation-intensity').value) * 100) + '%');
  $('animation-generate').onclick = async () => {
    const duration = Number($('animation-duration').value);
    if (!$('animation-duration').checkValidity() || !duration) {
      $('animation-duration').reportValidity();
      return;
    }
    status('animation-generation-status', 'Generating local candidate…');
    const result = await run(() => api.animationGenerate($('animation-asset').value, $('animation-mode').value,
      { duration, intensity: Number($('animation-intensity').value), autumnColor: $('animation-autumn').checked }), true);
    if (result) status('animation-generation-status', 'Candidate saved.');
  };
  $('animation-play').onclick = () => {
    if (playing) return stop();
    if (!mixer) return;
    if (job?.mode === 'growth' && mixer.time >= clip.duration) scrub(0);
    playing = true;
    previousTime = performance.now();
    status('animation-play', 'Pause');
    frame = requestAnimationFrame(tick);
  };
  $('animation-scrub').oninput = () => {
    stop();
    const time = Number($('animation-scrub').value);
    if (clip && time > 0.05) viewed = true;
    scrub(time);
    sync();
  };
  for (const decision of ['approve', 'reject']) {
    $(`animation-${decision}`).onclick = () => run(() => api.animationReview(job.jobId, decision), true);
  }
  for (const format of ['glb', 'usdz']) {
    $(`animation-${format}`).onclick = async () => {
      const result = await run(() => api.animationExport(job.jobId, format));
      if (result) status('animation-export-status', result.canceled ? 'Export canceled.' : `Exported ${format.toUpperCase()}${result.path ? ' to ' + result.path : ''}.`);
    };
  }
  sync();
  return {
    show() { active = true; refresh(); },
    hide() { if (active) { active = false; clear(); } },
  };
}
