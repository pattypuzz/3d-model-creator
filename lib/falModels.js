/**
 * Per-model adapter map for the fal.ai 3D generation pipeline.
 *
 * Each adapter knows three things:
 *   - modelId            the fal endpoint id (used with the @fal-ai/client `subscribe`/`queue` API)
 *   - buildInput(...)    the model-specific JSON request body
 *   - extractGlbUrl(...) pulls the downloadable mesh URL out of the COMPLETED response
 *
 * IMPORTANT — fal image inputs must be a REAL URL, NOT a data: URI. fal's image-to-3D models reject a
 * `data:image/...;base64,...` value (the COMPLETED job then fails its result fetch with HTTP 422
 * `file_download_error`). The caller (falClient.js) therefore uploads the image to fal storage FIRST
 * (`fal.storage.upload`) and passes the returned hosted URL in as `GenSource.value`. So for an image
 * source, `value` here is always a hosted fal URL — never a data URI.
 *
 * Model ids + input/output field names:
 *   - tripo3d/tripo/v2.5/image-to-3d  — image_url (hosted URL); output model_mesh.url
 *   - fal-ai/hunyuan3d/v2             — input_image_url (hosted URL); output model_mesh.url
 *   - fal-ai/hyper3d/rodin           — prompt | input_image_urls[] (hosted URLs); output model_mesh.url
 */

/**
 * Tolerant deep scan: walk an arbitrary result object and return the first string value that looks
 * like a downloadable GLB/GLTF URL. Used as a fallback when the known field is missing/renamed.
 * @param {unknown} node
 * @returns {string | undefined}
 */
function scanForGlbUrl(node) {
  const stack = [node];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (cur == null) continue;
    if (typeof cur === 'string') {
      const p = cur.split('?')[0].toLowerCase();
      if (/^https?:\/\//.test(cur) && (p.endsWith('.glb') || p.endsWith('.gltf'))) {
        return cur;
      }
      continue;
    }
    if (typeof cur !== 'object') continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const v of Object.values(cur)) stack.push(v);
  }
  return undefined;
}

/**
 * Try a known dotted path (e.g. "model_mesh.url") then fall back to a deep scan.
 * @param {Record<string, unknown>} result
 * @param {string[]} knownPaths
 * @returns {string}
 */
function pickGlbUrl(result, knownPaths) {
  for (const dotted of knownPaths) {
    let cur = result;
    for (const key of dotted.split('.')) {
      if (cur && typeof cur === 'object' && key in cur) {
        cur = cur[key];
      } else {
        cur = undefined;
        break;
      }
    }
    if (typeof cur === 'string' && cur.length > 0) return cur;
  }
  const scanned = scanForGlbUrl(result);
  if (scanned) return scanned;
  throw new Error(
    `Could not find a GLB/GLTF url in the fal result. Tried ${JSON.stringify(knownPaths)} then a deep scan. ` +
      `Raw result: ${JSON.stringify(result).slice(0, 800)}`,
  );
}

/**
 * @typedef {Object} GenSource
 * @property {'image'|'prompt'} kind
 * @property {string} value   - for kind==='prompt': the prompt text; for kind==='image': a HOSTED fal
 *                              storage URL (NOT a data: URI — see the file header).
 */

const MODELS = {
  // Tripo v2.5 image-to-3d — cheap + fast, the iterate-on-it model. Image only.
  tripo: {
    modelId: 'tripo3d/tripo/v2.5/image-to-3d',
    buildInput(src) {
      if (src.kind !== 'image') {
        throw new Error('Tripo (image-to-3d) requires an image; it does not take a text prompt.');
      }
      return { image_url: src.value, texture: 'standard', pbr: true };
    },
    extractGlbUrl(result) {
      return pickGlbUrl(result, ['model_mesh.url', 'pbr_model.url', 'base_model.url']);
    },
  },

  // Rodin / Hyper3D — the clean final. Takes a prompt OR image(s).
  rodin: {
    modelId: 'fal-ai/hyper3d/rodin',
    buildInput(src) {
      if (src.kind === 'prompt') {
        return { prompt: src.value, geometry_file_format: 'glb' };
      }
      return { input_image_urls: [src.value], geometry_file_format: 'glb' };
    },
    extractGlbUrl(result) {
      return pickGlbUrl(result, ['model_mesh.url']);
    },
  },

  // Hunyuan3D v2 — image-to-3d alternative.
  hunyuan: {
    modelId: 'fal-ai/hunyuan3d/v2',
    buildInput(src) {
      if (src.kind !== 'image') {
        throw new Error('Hunyuan (image-to-3d) requires an image; it does not take a text prompt.');
      }
      return { input_image_url: src.value, textured_mesh: true };
    },
    extractGlbUrl(result) {
      return pickGlbUrl(result, ['model_mesh.url']);
    },
  },
};

const MODEL_KEYS = Object.keys(MODELS);

module.exports = { MODELS, MODEL_KEYS, scanForGlbUrl };
