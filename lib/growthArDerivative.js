/** Separate AR compatibility conversion of an immutable approved growth master. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {parseGlb} = require('./plantEnhancement');
const {checkResources,assertArVertexColorCompatibility} = require('./plantGrowth');
const {localBlender} = require('./plantGeometry');

const run = promisify(execFile);
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const MAX_BYTES = 256 * 1024 * 1024;
const AR_RECIPE = 'growth-ar-compatibility-v1';

function alphaInventory(bytes) {
  const {json, remaining} = parseGlb(bytes);
  return (json.materials || []).map((material,index) => {
    const texture = material.pbrMetallicRoughness?.baseColorTexture;
    const image = texture ? json.images?.[json.textures?.[texture.index]?.source] : null;
    const view = image ? json.bufferViews?.[image.bufferView] : null;
    if (image && (!view || view.buffer !== 0 || !Number.isSafeInteger(view.byteLength) || view.byteLength <= 0 ||
        !Number.isSafeInteger(view.byteOffset ?? 0) || (view.byteOffset ?? 0) < 0 ||
        (view.byteOffset ?? 0) + view.byteLength > json.buffers[0].byteLength)) throw new Error('Invalid embedded base-color texture.');
    const offset = 8 + (view?.byteOffset ?? 0);
    return {index, mode:material.alphaMode || 'OPAQUE', cutoff:material.alphaCutoff ?? 0.5,
      factor:material.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1,
      imageSha256:view ? hash(remaining.subarray(offset,offset+view.byteLength)) : null};
  });
}

async function requireStorage(directory) {
  const disk = await fs.statfs(directory);
  let availableGb = disk.bavail*disk.bsize/1024**3;
  const capacity = path.join(os.homedir(),'Developer','claude-reports','_scripts','disk-avail.sh');
  try {
    const {stdout} = await run(capacity,[],{timeout:10000,maxBuffer:32768});
    const measured = Number(stdout.match(/avail_gb=(\d+)/)?.[1]);
    if (Number.isFinite(measured)) availableGb = measured;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Could not determine available disk capacity.');
  }
  if (availableGb < 100) throw new Error('Growth AR conversion requires at least 100 GB available storage.');
}

async function generateArDerivative(bytes,directory,target,options={}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) throw new Error('Growth AR conversion requires a GLB under 256 MB.');
  const hasVertexColors = assertArVertexColorCompatibility(bytes);
  const sourceAlpha = alphaInventory(bytes);
  if (!target || !['heightFt','spreadFt'].every(field => Number.isFinite(target[field]) && target[field] > 0)) throw new Error('Growth AR conversion requires exact stage dimensions.');
  options.signal?.throwIfAborted();
  await checkResources();
  await requireStorage(directory);
  const blender = await localBlender();
  const source = path.join(directory,'candidate.glb');
  const config = path.join(directory,'configuration.json');
  const usdz = path.join(directory,'candidate.usdz');
  const preview = path.join(directory,'preview.png');
  const receipt = path.join(directory,'worker-receipt.json');
  const worker = path.join(__dirname,'plant-worker','growth_ar_derivative.py').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
  await fs.writeFile(source,bytes,{flag:'wx'});
  await fs.writeFile(config,JSON.stringify({target}),{flag:'wx'});
  try {
    await run(blender,['-b','-t','4','--python-exit-code','7','--python',worker,'--',source,config,usdz,preview,receipt],{signal:options.signal,timeout:600000,maxBuffer:4*1024*1024});
  } catch (error) {
    const detail = await fs.readFile(receipt,'utf8').then(JSON.parse).catch(()=>null);
    throw new Error(detail?.reason || String(error.stderr || error.message).slice(-1600));
  }
  const evidence = JSON.parse(await fs.readFile(receipt,'utf8'));
  const candidateBytes = await fs.readFile(source);
  const usdzBytes = await fs.readFile(usdz);
  const previewBytes = await fs.readFile(preview);
  if ((hasVertexColors && !evidence.usdzVertexColorVerification) || !evidence.verified || !evidence.usdzPlacementVerified || !evidence.alphaTextureChannelsVerified || !evidence.triangleGeometryVerified || hash(candidateBytes)!==hash(bytes) ||
      evidence.sourceSha256!==hash(bytes) || evidence.usdzSha256!==hash(usdzBytes) || evidence.previewSha256!==hash(previewBytes) ||
      !previewBytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Growth AR derivative worker evidence failed verification.');
  const checked = await run('/usr/bin/usdchecker',['--arkit',usdz],{signal:options.signal,timeout:60000,maxBuffer:1024*1024});
  return {...evidence,recipe:AR_RECIPE,candidateSha256:hash(candidateBytes),candidateBytes:candidateBytes.length,
    usdzBytes:usdzBytes.length,previewBytes:previewBytes.length,sourceAlpha,
    arStatus:'verified-structure-and-bounds',usdzValidation:checked.stdout.trim(),
    ...(hasVertexColors ? {usdzVertexColorParity:'verified indexed face-corner values; primary color is neutral; optical parity unverified'} : {}),
    usdzOpticalParity:'visual-review-required',optimizationStatus:'compatibility-conversion-only',onDevicePerformance:'unverified'};
}

module.exports = {generateArDerivative, AR_RECIPE};
