const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { resolveLibraryFile, deleteModel } = require('../lib/library.js');

test('library only reads or deletes direct regular files, outside and symlink targets survive', async t => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'creator-library-safety-'));
  t.after(() => fs.rm(scratch, { recursive:true, force:true }));
  const library = path.join(scratch,'library'), other = path.join(scratch,'outside');
  await fs.mkdir(library); await fs.mkdir(other);
  const original = path.join(other,'specimen.glb');
  const direct = path.join(library,'local.glb');
  await fs.writeFile(original,'protected fixture'); await fs.writeFile(direct,'local fixture');
  await fs.symlink(original,path.join(library,'linked.glb'));
  await fs.symlink(other,path.join(library,'nested'));
  for (const forbidden of [original,path.join(library,'linked.glb'),path.join(library,'nested','specimen.glb')]) {
    await assert.rejects(resolveLibraryFile(library,forbidden));
    await assert.rejects(deleteModel(library,forbidden));
  }
  assert.equal(await fs.readFile(original,'utf8'),'protected fixture');
  assert.equal(await resolveLibraryFile(library,direct),await fs.realpath(direct));
  await deleteModel(library,direct);
  await assert.rejects(fs.stat(direct),{code:'ENOENT'});
  assert.equal(await fs.readFile(original,'utf8'),'protected fixture');
});
