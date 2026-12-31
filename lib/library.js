/**
 * library — pure helpers for the model Library (no Electron deps, so they're unit-testable).
 *
 * The Electron IPC handlers in main.js are thin wrappers around these: main.js supplies the active
 * output directory (from its persisted pref) and calls these for listing + path-guarding. Keeping the
 * logic here means `npm run check` can verify the listing, sort, raw-flagging, and the traversal
 * guards without launching Electron.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

/** True if `child` resolves to a real path strictly INSIDE `parent` (blocks ../ traversal + the dir itself). */
function isInsideDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * List the .glb models in `dir`, newest-first. Includes optimized + raw GLBs; `*.raw.glb` are flagged
 * `raw: true`. Non-.glb files are skipped. A missing directory yields an empty list (not an error).
 * @param {string} dir
 * @returns {Promise<Array<{name:string,path:string,sizeKB:number,mtimeMs:number,raw:boolean}>>}
 */
async function listModels(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const models = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (!/\.glb$/i.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    try {
      const st = await fsp.stat(full);
      models.push({
        name: ent.name,
        path: full,
        sizeKB: Math.max(1, Math.round(st.size / 1024)),
        mtimeMs: st.mtimeMs,
        raw: /\.raw\.glb$/i.test(ent.name),
      });
    } catch {
      /* skip files that vanished mid-scan */
    }
  }
  models.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first
  return models;
}

/**
 * Validate that `filePath` is a .glb safely inside `dir`. Throws a clear error otherwise. Returns the
 * resolved path on success. Used by the delete/reveal guards.
 * @param {string} dir
 * @param {string} filePath
 * @param {{ requireGlb?: boolean }} [opts]
 * @returns {string}
 */
function assertModelPath(dir, filePath, { requireGlb = true } = {}) {
  if (typeof filePath !== 'string' || !filePath) throw new Error('No file path.');
  if (requireGlb && !/\.glb$/i.test(filePath)) throw new Error('Refusing to act on a non-GLB file.');
  if (!isInsideDir(dir, filePath)) throw new Error('Refusing to act on a path outside the output folder.');
  return path.resolve(filePath);
}

/** Delete a model after guarding it. @param {string} dir @param {string} filePath */
async function deleteModel(dir, filePath) {
  const resolved = await resolveLibraryFile(dir, filePath);
  await fsp.unlink(resolved);
  return resolved;
}

/** Only direct regular non-symlink files in the explicitly selected library are actionable. */
async function resolveLibraryFile(dir, filePath, { requireGlb = true } = {}) {
  const requested = assertModelPath(dir, filePath, { requireGlb });
  if (path.dirname(requested) !== path.resolve(dir)) throw new Error('Choose a file directly in the active output folder.');
  const root = await fsp.realpath(dir);
  const resolved = path.join(root, path.basename(requested));
  const stat = await fsp.lstat(resolved);
  if (!stat.isFile() || stat.isSymbolicLink() || await fsp.realpath(resolved) !== resolved) throw new Error('Choose a regular file in the active output folder.');
  return resolved;
}

/**
 * Make a trailing-edge debounced wrapper of `fn`. A burst of calls within `waitMs` coalesces into a
 * single call `waitMs` after the LAST call. Returns the wrapper with a `.cancel()` to clear a pending
 * timer. Used by the folder-watcher so a flurry of fs.watch events → one refresh.
 * @param {(...args:any[])=>void} fn
 * @param {number} waitMs
 */
function debounce(fn, waitMs) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, waitMs);
  };
  wrapped.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return wrapped;
}

module.exports = { isInsideDir, listModels, assertModelPath, resolveLibraryFile, deleteModel, debounce, _fs: fs };
