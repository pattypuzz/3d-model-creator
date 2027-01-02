/** Finder-safe discovery of optional user-installed local workers. */
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

const modelName = '001_classicalSR_DF2K_s64w8_SwinIR-M_x2.pth';
const runtimeRoot = () => path.join(os.homedir(), 'Library', 'Application Support', '3D Model Creator', 'Runtimes');
const runtime = (...parts) => path.join(runtimeRoot(), ...parts);
const home = (...parts) => path.join(os.homedir(), ...parts);

function accessible(file, mode = fs.constants.R_OK) {
  try { fs.accessSync(file, mode); return true; } catch { return false; }
}
function executable(file) {
  try { return path.isAbsolute(file) && accessible(file, fs.constants.X_OK) && fs.statSync(file).isFile(); }
  catch { return false; }
}
function readableFile(file) {
  try { return path.isAbsolute(file) && accessible(file) && fs.statSync(file).isFile() && fs.statSync(file).size > 0; }
  catch { return false; }
}
function firstExecutable(candidates) { return candidates.filter(Boolean).find(executable); }
function blenderExecutable() {
  return firstExecutable([process.env.ISCAPE_PLANT_BLENDER, runtime('Blender.app', 'Contents', 'MacOS', 'Blender'),
    '/Applications/Blender.app/Contents/MacOS/Blender', home('Applications', 'Blender.app', 'Contents', 'MacOS', 'Blender'),
    '/opt/homebrew/bin/blender', '/usr/local/bin/blender', home('Developer', '_tools', 'Blender.app', 'Contents', 'MacOS', 'Blender')]);
}
function cwebpExecutable() {
  const searchPath = (process.env.PATH || '').split(path.delimiter).filter(directory => path.isAbsolute(directory));
  return firstExecutable([process.env.ISCAPE_CWEBP, runtime('bin', 'cwebp'), '/opt/homebrew/bin/cwebp', '/usr/local/bin/cwebp',
    ...searchPath.map(directory => path.join(directory, 'cwebp'))]);
}
function mfluxRoots() {
  return [process.env.ISCAPE_PLANT_MFLUX_HOME, runtime('mflux'), home('AI', 'plant-enhancement', 'mflux'),
    home('Developer', '_out', '2026-12-28-local-botanical-benchmark', 'mflux')].filter(Boolean);
}
function mattingRoots() {
  return process.env.ISCAPE_PLANT_MATTING_HOME ? [process.env.ISCAPE_PLANT_MATTING_HOME] :
    [runtime('matting'), home('Developer', '_tools', 'plant-enhancement-matting')];
}
function mattingRuntime() {
  for (const root of mattingRoots()) {
    const python = path.join(root, '.venv/bin/python');
    const weights = path.join(root, 'birefnet-matting.onnx');
    if (executable(python) && readableFile(weights)) return { root, python, weights };
  }
  return null;
}
function imagePython({ mattingFirst = false, includeMatting = true } = {}) {
  const roots = mattingFirst ? [...mattingRoots(), ...mfluxRoots()] : [...mfluxRoots(), ...(includeMatting ? mattingRoots() : [])];
  return firstExecutable([process.env.ISCAPE_PLANT_PYTHON, runtime('image', '.venv/bin/python'),
    ...roots.map(root => path.join(root, '.venv/bin/python'))]);
}
function detailRuntime() {
  const python = firstExecutable(process.env.ISCAPE_PLANT_SUPERRES_PYTHON ? [process.env.ISCAPE_PLANT_SUPERRES_PYTHON] : [runtime('swinir', '.venv/bin/python'), home('AI', 'ComfyUI', 'venv/bin/python')]);
  const weights = (process.env.ISCAPE_PLANT_SUPERRES_MODEL ? [process.env.ISCAPE_PLANT_SUPERRES_MODEL] : [runtime('swinir', modelName), home('Developer', '_tools', 'plant-enhancement-models', modelName)])
    .filter(Boolean).find(readableFile);
  return python && weights ? { python, weights } : null;
}
function mlxPython() {
  return firstExecutable(process.env.ISCAPE_MLX_PYTHON ? [process.env.ISCAPE_MLX_PYTHON] : [runtime('mlx', '.venv/bin/python'),
    home('Developer', '_out', '2026-12-28-advanced-plant-reconstruction', 'mlx-spatial', '.venv', 'bin', 'python')]);
}
// Blender ships Python alongside its app. That interpreter can run the
// standard-library animation worker without requiring Xcode on a fresh Mac.
function blenderPython() {
  const blender = blenderExecutable();
  if (!blender) return undefined;
  try {
    const resources = path.resolve(path.dirname(fs.realpathSync(blender)), '..', 'Resources');
    for (const version of fs.readdirSync(resources).filter(name => /^\d+\.\d+$/.test(name)).sort().reverse()) {
      const bin = path.join(resources, version, 'python', 'bin');
      const python = firstExecutable(fs.readdirSync(bin).filter(name => /^python3(\.\d+)?$/.test(name)).map(name => path.join(bin, name)));
      if (python) return python;
    }
  } catch { /* Blender may be installed as a standalone executable. */ }
  return undefined;
}
function standardPython() {
  let systemPython;
  if (process.platform === 'darwin') {
    // /usr/bin/python3 is a developer-tools shim on macOS. Avoid invoking it
    // when those tools are absent, which can trigger a system install dialog.
    try {
      const developer = execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (developer && executable('/usr/bin/python3')) systemPython = '/usr/bin/python3';
    } catch { /* Try a separately installed interpreter. */ }
  }
  const python = firstExecutable([process.env.ISCAPE_PLANT_PYTHON, systemPython, imagePython(), '/opt/homebrew/bin/python3', '/usr/local/bin/python3', blenderPython()]);
  if (!python) throw new Error('This worker needs Python. Install local Python or Blender, then refresh local engines in Settings.');
  return python;
}
async function pythonModules(python, modules) {
  if (!python) return false;
  try {
    const { stdout } = await run(python, ['-I', '-B', '-c', 'import importlib.util,sys;print("creator-runtime-configured" if all(importlib.util.find_spec(name) for name in sys.argv[1:]) else "missing")', ...modules],
      { timeout: 5000, maxBuffer: 32768 });
    return stdout.trim() === 'creator-runtime-configured';
  } catch { return false; }
}
async function diagnostics() {
  const detail = detailRuntime();
  const matte = mattingRuntime();
  const swiftTools = process.platform === 'darwin' && await run('/usr/bin/xcode-select', ['-p'], { timeout: 3000, maxBuffer: 32768 })
    .then(({stdout}) => executable(path.join(stdout.trim(), 'usr', 'bin', 'swiftc')) || executable(path.join(stdout.trim(), 'Toolchains', 'XcodeDefault.xctoolchain', 'usr', 'bin', 'swiftc')), () => false);
  const [image, detailModules, matteModules, mlx] = await Promise.all([
    pythonModules(imagePython(), ['numpy', 'PIL']),
    pythonModules(detail?.python, ['numpy', 'PIL', 'scipy', 'torch', 'spandrel']),
    pythonModules(matte?.python, ['numpy', 'PIL', 'onnxruntime']),
    pythonModules(mlxPython(), ['numpy', 'PIL', 'mlx']),
  ]);
  return { root: runtimeRoot(), imagePython: image, detail: detailModules, matte: matteModules, mlx,
    cwebp: !!cwebpExecutable(), usdchecker: executable('/usr/bin/usdchecker'), swiftTools };
}
module.exports = { runtimeRoot, blenderExecutable, cwebpExecutable, mfluxRoots, mattingRoots, mattingRuntime, imagePython, detailRuntime, mlxPython, standardPython, diagnostics };
