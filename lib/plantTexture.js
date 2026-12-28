/** Exact embedded GLB base-color atlas edit. All geometry and other payloads are preserved. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { parseGlb } = require('./plantEnhancement');
const MAX_TEXTURE_BYTES = 128 * 1024 * 1024;
const MAX_GLB_BYTES = 256 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const align4 = number => Math.ceil(number / 4) * 4;

function imageDimensions(bytes, format) {
  if (format === 'png' && bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (format !== 'jpeg' || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return null;
  const frameMarkers = new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf]);
  for (let cursor = 2; cursor + 4 <= bytes.length;) {
    if (bytes[cursor++] !== 0xff) break;
    const marker = bytes[cursor++];
    if (marker === 0xff) { cursor--; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    const size = bytes.readUInt16BE(cursor);
    if (size < 2 || cursor + size > bytes.length) break;
    if (frameMarkers.has(marker) && size >= 7) return { width: bytes.readUInt16BE(cursor + 5), height: bytes.readUInt16BE(cursor + 3) };
    cursor += size;
  }
  return null;
}

function findTarget(bytes, materialIndex) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_GLB_BYTES) throw new Error('Invalid GLB texture source.');
  const { json, remaining } = parseGlb(bytes);
  if (remaining.length < 8 || remaining.readUInt32LE(4) !== 0x004e4942 || remaining.readUInt32LE(0) !== remaining.length - 8) throw new Error('Texture edit requires a single embedded GLB binary chunk.');
  if ((json.extensionsUsed || []).includes('EXT_meshopt_compression')) throw new Error('Meshopt GLBs are not supported for byte-preserving texture replacement.');
  if (!Number.isInteger(materialIndex) || materialIndex < 0) throw new Error('Choose a valid material.');
  const slot = json.materials?.[materialIndex]?.pbrMetallicRoughness?.baseColorTexture;
  const texture = json.textures?.[slot?.index];
  if (!slot || !Number.isInteger(texture?.source) || texture.extensions) throw new Error('This material has no directly supported embedded base-color atlas.');
  const imageIndex = texture.source;
  const image = json.images?.[imageIndex];
  const imageView = image?.bufferView;
  const format = { 'image/png': 'png', 'image/jpeg': 'jpeg' }[image?.mimeType];
  const bin = remaining.subarray(8);
  const views = json.bufferViews;
  const selected = views?.[imageView];
  if (!format || !Number.isInteger(imageView) || !selected || !Array.isArray(views)) throw new Error('Only embedded PNG and JPEG base-color atlases are supported.');
  if (selected.extensions || selected.target || selected.byteStride) throw new Error('The atlas buffer view is not dedicated image data.');
  const length = selected.byteLength, start = selected.byteOffset || 0, end = start + length, paddedEnd = align4(end);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_TEXTURE_BYTES || !Number.isSafeInteger(start) || start < 0 || start % 4 || end > json.buffers[0].byteLength || paddedEnd > bin.length) throw new Error('Invalid texture buffer range.');
  for (const [index, view] of views.entries()) {
    if (view.buffer !== 0 || !Number.isSafeInteger(view.byteLength) || view.byteLength <= 0 || !Number.isSafeInteger(view.byteOffset || 0) || (view.byteOffset || 0) < 0 || (view.byteOffset || 0) + view.byteLength > json.buffers[0].byteLength) throw new Error('Invalid GLB buffer-view range.');
    const offset = view.byteOffset || 0;
    if (index !== imageView && offset < paddedEnd && offset + view.byteLength > start) throw new Error('The atlas overlaps another buffer view.');
  }
  // Reject shared source images and material slots: a single-material operation must not silently modify other bindings.
  if (json.textures.some((item,index) => index !== slot.index && (item.source === imageIndex || Object.values(item.extensions || {}).some(value => value?.source === imageIndex)))) throw new Error('This image is shared by multiple textures.');
  function sharedReference(node) {
    if (!node || typeof node !== 'object') return false;
    if (node === slot || node === image) return false;
    if (node.bufferView === imageView) return true;
    return Object.entries(node).some(([key, value]) => {
      if (key.endsWith('Texture') && value !== slot && value?.index === slot.index) return true;
      return sharedReference(value);
    });
  }
  if (sharedReference(json)) throw new Error('The image buffer or texture is shared by another GLB binding.');
  const imageBytes = bin.subarray(start, end);
  const dimensions = imageDimensions(imageBytes, format);
  if (!dimensions || !dimensions.width || !dimensions.height || dimensions.width * dimensions.height > 32_000_000) throw new Error('The atlas has invalid or unsupported image dimensions.');
  return { json, bin, imageIndex, imageView, start, end, paddedEnd, format, dimensions, imageBytes };
}

function extractBaseColor(bytes, materialIndex) {
  const target = findTarget(bytes, materialIndex);
  return { bytes: Buffer.from(target.imageBytes), format: target.format, mimeType: target.json.images[target.imageIndex].mimeType, dimensions: target.dimensions, imageIndex: target.imageIndex };
}

async function pythonExecutable() {
  const home = os.homedir();
  const roots = [process.env.ISCAPE_PLANT_MFLUX_HOME, path.join(home, 'AI', 'plant-enhancement', 'mflux'), path.join(home, 'Developer', '_out', '2026-12-28-local-botanical-benchmark', 'mflux')].filter(Boolean);
  const candidates = [process.env.ISCAPE_PLANT_PYTHON, ...roots.map(root => path.join(root, '.venv', 'bin', 'python'))].filter(Boolean);
  for (const candidate of candidates) {
    try { await fs.access(candidate, require('node:fs').constants.X_OK); return candidate; }
    catch { /* This isolated Python environment is unavailable. */ }
  }
  throw new Error('The local image worker environment is unavailable. Configure ISCAPE_PLANT_MFLUX_HOME with Pillow.');
}

async function lockAlpha(original, edit) {
  const executable = await pythonExecutable();
  const worker = path.join(__dirname, 'plant-worker', 'texture_alpha.py').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  const header = Buffer.alloc(8);
  header.writeUInt32LE(original.length, 0); header.writeUInt32LE(edit.length, 4);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [worker], { stdio: ['pipe','pipe','pipe'] });
    const chunks = []; let total = 0, errorText = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', bytes => {
      total += bytes.length;
      if (total > MAX_TEXTURE_BYTES + 8192) child.kill('SIGKILL');
      else chunks.push(bytes);
    });
    child.stderr.on('data', bytes => { errorText = (errorText + bytes.toString()).slice(-4096); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Texture alpha verification failed. ${errorText.trim()}`));
      try {
        const response = Buffer.concat(chunks);
        if (response.length < 8) throw new Error('Empty texture worker response.');
        const imageLength = response.readUInt32LE(0), evidenceLength = response.readUInt32LE(4);
        if (!imageLength || imageLength > MAX_TEXTURE_BYTES || evidenceLength > 8192 || response.length !== 8 + imageLength + evidenceLength) throw new Error('Invalid texture worker response.');
        const image = response.subarray(8, 8 + imageLength);
        if (!image.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Worker did not return PNG data.');
        const evidence = JSON.parse(response.subarray(8 + imageLength).toString());
        if (!evidence.preservedTextureAlpha) throw new Error('Texture alpha was not preserved.');
        resolve({ image, evidence });
      } catch (error) { reject(error); }
    });
    child.stdin.end(Buffer.concat([header, original, edit]));
  });
}

function encodeGlb(json, bin) {
  const raw = Buffer.from(JSON.stringify(json));
  const padded = Buffer.alloc(align4(raw.length), 0x20); raw.copy(padded);
  const header = Buffer.alloc(20), tail = Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67,0); header.writeUInt32LE(2,4); header.writeUInt32LE(28 + padded.length + bin.length,8);
  header.writeUInt32LE(padded.length,12); header.writeUInt32LE(0x4e4f534a,16);
  tail.writeUInt32LE(bin.length,0); tail.writeUInt32LE(0x004e4942,4);
  return Buffer.concat([header,padded,tail,bin]);
}

async function swapBaseColor(bytes, materialIndex, pngBytes) {
  const target = findTarget(bytes, materialIndex);
  if (!Buffer.isBuffer(pngBytes) || pngBytes.length > MAX_TEXTURE_BYTES || !pngBytes.subarray(0,8).equals(PNG_SIGNATURE)) throw new Error('Aligned edited PNG required.');
  const { image, evidence } = await lockAlpha(target.imageBytes, pngBytes);
  const replacement = Buffer.alloc(align4(image.length)); image.copy(replacement);
  const delta = replacement.length - (target.paddedEnd - target.start);
  const updatedBin = Buffer.concat([target.bin.subarray(0,target.start), replacement, target.bin.subarray(target.paddedEnd)]);
  const updated = JSON.parse(JSON.stringify(target.json));
  updated.bufferViews[target.imageView].byteLength = image.length;
  for (const [index, view] of updated.bufferViews.entries()) {
    if (index !== target.imageView && (view.byteOffset || 0) >= target.paddedEnd) view.byteOffset = (view.byteOffset || 0) + delta;
  }
  updated.images[target.imageIndex].mimeType = 'image/png';
  updated.buffers[0].byteLength = Math.max(updated.buffers[0].byteLength + delta, target.start + image.length);
  for (const [index, original] of target.json.bufferViews.entries()) {
    if (index === target.imageView) continue;
    const before = original.byteOffset || 0, after = updated.bufferViews[index].byteOffset || 0;
    if (!target.bin.subarray(before,before+original.byteLength).equals(updatedBin.subarray(after,after+original.byteLength))) throw new Error('Non-image buffer data changed.');
  }
  const output = encodeGlb(updated, updatedBin);
  if (output.length > MAX_GLB_BYTES) throw new Error('Edited texture would exceed the GLB size limit.');
  const verified = findTarget(output, materialIndex);
  if (!verified.imageBytes.equals(image)) throw new Error('Embedded output texture failed verification.');
  for (const key of Object.keys(target.json)) {
    if (['bufferViews','buffers','images'].includes(key)) continue;
    if (JSON.stringify(target.json[key]) !== JSON.stringify(verified.json[key])) throw new Error('Scene metadata changed unexpectedly.');
  }
  return { output, evidence: { ...evidence, materialIndex, imageIndex: target.imageIndex, originalTextureSha256: hash(target.imageBytes), editTextureSha256: hash(pngBytes), finalTextureSha256: hash(image), sourceSha256: hash(bytes), candidateSha256: hash(output), originalTextureBytes: target.imageBytes.length, newTextureBytes: image.length, nonImageBufferViewsIdentical: updated.bufferViews.length - 1, unchangedMeshNodesMaterialJson: true } };
}
module.exports = { extractBaseColor, swapBaseColor };
