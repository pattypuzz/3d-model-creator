/** Derived local 2D exports. The accepted asset remains the immutable master. */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const run = promisify(execFile);
const MAX_SIDE = 8192;
const MAX_PIXELS = 32_000_000;
const presets = new Set(['original','512','1024','2048','4096','custom']);
const formats = new Set(['png','webp-lossless','webp-lossy']);

function normalizeCutoutExport(options = {}) {
  const { size = 'original', format = 'png', compression = 'preserve', quality: requestedQuality = 90 } = options;
  if (!presets.has(size) || !formats.has(format) || !['preserve','fast','standard','maximum'].includes(compression)) throw new Error('Choose a valid size, format and compression option.');
  if (compression==='preserve'&&(size!=='original'||format!=='png')) throw new Error('Unchanged encoding is available only for original-size PNG. Choose a compression setting for other exports.');
  const quality = format === 'webp-lossy' ? requestedQuality : 90;
  if (!Number.isInteger(quality) || quality < 50 || quality > 100) throw new Error('Choose WebP quality between 50 and 100.');
  let width = null, height = null;
  if (size === 'custom') {
    ({width,height}=options);
    if (![width,height].every(n=>Number.isInteger(n)&&n>=16&&n<=MAX_SIDE)||width*height>MAX_PIXELS) throw new Error('Custom export dimensions must be 16–8192 pixels and at most 32 megapixels.');
  }
  return { size, format, compression, quality, width, height };
}

async function pythonExecutable() {
  const home=os.homedir();
  const roots=[process.env.ISCAPE_PLANT_MFLUX_HOME,path.join(home,'AI/plant-enhancement/mflux'),path.join(home,'Developer/_out/2026-12-28-local-botanical-benchmark/mflux'),process.env.ISCAPE_PLANT_MATTING_HOME||path.join(home,'Developer/_tools/plant-enhancement-matting')].filter(Boolean);
  for(const executable of [process.env.ISCAPE_PLANT_PYTHON,...roots.map(root=>path.join(root,'.venv/bin/python'))].filter(Boolean)) {
    try { await fs.access(executable,require('node:fs').constants.X_OK); return executable; } catch { /* try next isolated runtime */ }
  }
  throw new Error('Custom cutout exports require the local image-processing runtime. Configure ISCAPE_PLANT_PYTHON.');
}

async function renderCutoutExport(source, destination, options) {
  const normalized=normalizeCutoutExport(options);
  const python=await pythonExecutable();
  const worker=path.join(__dirname,'plant-worker','cutout_export.py').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
  const {stdout}=await run(python,[worker,source,destination,JSON.stringify(normalized)],{timeout:90000,maxBuffer:1024*1024,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  const evidence=JSON.parse(stdout);
  const bytes=await fs.readFile(destination);
  const hash=createHash('sha256').update(bytes).digest('hex');
  if(evidence.sha256!==hash||evidence.bytes!==bytes.length||!evidence.decodedAlphaVerified) throw new Error('Derived cutout export receipt failed verification.');
  return evidence;
}
module.exports={normalizeCutoutExport,renderCutoutExport};
