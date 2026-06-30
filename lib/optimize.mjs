/**
 * optimize — shrink a generated GLB for real-time use, in-process via the @gltf-transform JS API.
 *
 * This module is an ES MODULE (.mjs) ON PURPOSE: @gltf-transform/* and some of their transitive deps
 * (e.g. property-graph) are ESM-only, and Electron's CommonJS main process cannot `require()` an ES
 * module. main.js therefore loads this via dynamic `import()`.
 *
 * WHY: raw fal/Tripo output is huge (e.g. ~286k triangles / ~8.5 MB) and unusable on a map. The same
 * model optimized lands around ~2k triangles / ~44 KB with no visible quality loss. We run this
 * automatically after every successful generation so the optimized GLB is what gets previewed AND
 * saved.
 *
 * Pipeline (matches `gltf-transform optimize` with the requested knobs):
 *   - dedup        : merge duplicate accessors/meshes/textures
 *   - flatten/join : collapse the scene graph + merge compatible meshes (fewer draw calls)
 *   - weld         : merge equivalent vertices (REQUIRED before simplify for good results)
 *   - simplify     : meshoptimizer decimation (ratio 0 = max, constrained by error ~0.0015)
 *   - prune        : drop unused nodes/materials/textures left behind
 *   - textureCompress : resize textures to <=256px (sharp encoder), keep format
 *   - quantize     : pack vertex attributes to smaller int types
 *   - meshopt      : EXT_meshopt_compression (the renderer wires MeshoptDecoder to read it)
 *
 * NOTE: because output uses EXT_meshopt_compression (and quantization), the THREE GLTFLoader MUST
 * have a MeshoptDecoder set (done in the renderer) or it cannot load the result.
 */
import { createRequire } from 'node:module';

import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import {
  dedup,
  flatten,
  join,
  weld,
  simplify,
  prune,
  textureCompress,
  quantize,
} from '@gltf-transform/functions';
import { MeshoptSimplifier, MeshoptEncoder } from 'meshoptimizer';

const require = createRequire(import.meta.url);

/** Default optimize settings (the requested knobs). */
export const DEFAULTS = {
  simplify: true,
  simplifyError: 0.0015, // fraction of mesh radius; ~0.0015 = aggressive but visually lossless here
  textureSize: 256,
  compress: 'meshopt', // EXT_meshopt_compression
};

let sharpEncoder;
function getSharpEncoder() {
  if (sharpEncoder !== undefined) return sharpEncoder;
  try {
    sharpEncoder = require('sharp');
  } catch {
    sharpEncoder = null; // textureCompress falls back to a built-in resizer (fewer options, still works)
  }
  return sharpEncoder;
}

/** Sum triangle count across all mesh primitives (POINTS/LINES counted as 0). */
function countTriangles(document) {
  let tris = 0;
  for (const mesh of document.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const mode = prim.getMode(); // 4 === TRIANGLES
      const indices = prim.getIndices();
      const position = prim.getAttribute('POSITION');
      const count = indices ? indices.getCount() : position ? position.getCount() : 0;
      if (mode === 4) tris += Math.floor(count / 3);
    }
  }
  return tris;
}

/**
 * Optimize GLB bytes and return the optimized GLB bytes + before/after stats.
 *
 * @param {Buffer|Uint8Array} inputBytes
 * @param {Object} [opts]
 * @param {boolean} [opts.simplify]
 * @param {number} [opts.simplifyError]
 * @param {number} [opts.textureSize]
 * @param {'meshopt'|'none'} [opts.compress]
 * @param {(m: string) => void} [opts.onProgress]
 * @returns {Promise<{ bytes: Buffer, before: {triangles:number,bytes:number}, after: {triangles:number,bytes:number} }>}
 */
export async function optimizeGlb(inputBytes, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

  // meshoptimizer modules are WASM-backed and must be initialized before use.
  await MeshoptSimplifier.ready;
  await MeshoptEncoder.ready;

  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

  const inBuf = Buffer.isBuffer(inputBytes) ? inputBytes : Buffer.from(inputBytes);
  const document = await io.readBinary(new Uint8Array(inBuf));

  const before = { triangles: countTriangles(document), bytes: inBuf.length };

  const transforms = [dedup(), flatten(), join(), weld()];
  if (cfg.simplify) {
    // ratio: 0 = aim for maximum simplification, constrained by `error`.
    transforms.push(simplify({ simplifier: MeshoptSimplifier, ratio: 0, error: cfg.simplifyError }));
  }
  transforms.push(prune());
  if (cfg.textureSize && cfg.textureSize > 0) {
    const encoder = getSharpEncoder();
    const tcOpts = { resize: [cfg.textureSize, cfg.textureSize] };
    if (encoder) tcOpts.encoder = encoder;
    transforms.push(textureCompress(tcOpts));
  }
  transforms.push(quantize());

  onProgress('Optimizing mesh (dedup → weld → simplify → textures → quantize) ...');
  await document.transform(...transforms);

  if (cfg.compress === 'meshopt') {
    onProgress('Applying meshopt compression ...');
    // EXT_meshopt_compression — register via the extension + the encoder, then write.
    document
      .createExtension(EXTMeshoptCompression)
      .setRequired(true)
      .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
    io.registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
  }

  const outU8 = await io.writeBinary(document);
  const outBuf = Buffer.from(outU8);
  const after = { triangles: countTriangles(document), bytes: outBuf.length };
  onProgress(
    `Optimized: ${before.triangles.toLocaleString()} → ${after.triangles.toLocaleString()} tris, ` +
      `${(before.bytes / 1024).toFixed(0)} → ${(after.bytes / 1024).toFixed(0)} KB.`,
  );
  return { bytes: outBuf, before, after };
}
