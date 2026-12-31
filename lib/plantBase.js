/** Local base screen and operator-selected, non-destructive alpha removal. */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const run = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const PNG_SIGNATURE = Buffer.from([137,80,78,71,13,10,26,10]);

async function pythonPath() {
  const roots = [process.env.ISCAPE_PLANT_MATTING_HOME || path.join(os.homedir(),'Developer','_tools','plant-enhancement-matting'), process.env.ISCAPE_PLANT_MFLUX_HOME, path.join(os.homedir(),'AI','plant-enhancement','mflux'), path.join(os.homedir(),'Developer','_out','2026-12-28-local-botanical-benchmark','mflux')].filter(Boolean);
  for (const candidate of [process.env.ISCAPE_PLANT_PYTHON,...roots.map(root=>path.join(root,'.venv/bin/python'))].filter(Boolean)) {
    try { await fs.access(candidate,require('node:fs').constants.X_OK); return candidate; }
    catch { /* optional local runtime is unavailable */ }
  }
  throw new Error('Install the local image processing runtime to inspect or clean the plant base.');
}

async function baseOperation(bytes, polygons) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33 || bytes.length > 256*1024*1024 || !bytes.subarray(0,8).equals(PNG_SIGNATURE) || bytes[25]!==6) throw new Error('Base review requires an RGBA PNG.');
  if (polygons !== undefined && (!Array.isArray(polygons) || !polygons.length || polygons.length > 8 || polygons.some(polygon=>!Array.isArray(polygon)||polygon.length<3||polygon.length>128||polygon.some(point=>!Array.isArray(point)||point.length!==2||point.some(n=>!Number.isFinite(n)||n<0||n>1))))) throw new Error('Trace valid base removal regions.');
  const python = await pythonPath();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'plant-base-'));
  try {
    const source = path.join(dir,'source.png'), output = path.join(dir,'candidate.png');
    await fs.writeFile(source,bytes,{flag:'wx'});
    const worker = path.join(__dirname,'plant-worker','base_cleanup.py').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
    const args = [worker,source];
    if (polygons !== undefined) {
      const selection = path.join(dir,'selection.json');
      await fs.writeFile(selection,JSON.stringify(polygons),{flag:'wx'});
      args.push('--selection',selection,'--output',output);
    }
    const {stdout} = await run(python,args,{timeout:30000,maxBuffer:2*1024*1024});
    const evidence={...JSON.parse(stdout),sourceSha256:hash(bytes)};
    return polygons===undefined?evidence:{bytes:await fs.readFile(output),evidence:{...evidence,polygons}};
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
}

async function auditBase(bytes) { return baseOperation(bytes); }
async function trimBase(bytes, polygons) { return baseOperation(bytes,polygons); }
module.exports = {auditBase,trimBase};
