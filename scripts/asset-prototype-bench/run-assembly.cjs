/** node scripts/asset-prototype-bench/run-assembly.cjs PLAN_JSON NEW_OUTPUT_DIR
 * plan: {packageDir, assemblyId, originals:{representationId:sourceGLBPath}}.
 * Relative paths are based on the plan JSON directory.
 */
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {loadPrototype,selectAssembly} = require('../../lib/assetPrototype');
const {hash} = require('./external.cjs');
const [planPath, target] = process.argv.slice(2);
if (!planPath || !target) throw new Error('Provide assembly plan JSON and a new empty output directory');
const plan = JSON.parse(fs.readFileSync(planPath));
const output = path.resolve(target);
const resolve = filename => path.resolve(path.dirname(planPath),filename);
const packageDir = resolve(plan.packageDir);
const manifest = loadPrototype(packageDir);
const selection = selectAssembly(packageDir,plan.assemblyId);
const originals = {};
for (const id of new Set(selection.instances.map(instance=>instance.representationId))) {
  const rep = manifest.representations.find(value=>value.id===id);
  if (rep?.format!=='glb') throw new Error(`Assembly rendering requires GLB instances: ${id}`);
  const file = resolve(plan.originals[id]);
  const digest = hash(fs.readFileSync(file));
  if (digest!==rep.sha256) throw new Error(`Original SHA256 mismatch: ${id}`);
  originals[id] = {file,sha256:digest};
}
fs.mkdirSync(output,{recursive:true});
if (fs.readdirSync(output).length) throw new Error('Assembly benchmark output directory must be empty');
const report = { families:[], assemblyInput:{packageDir,selection,originals},
  methods:{ assembly:'authored meter translations, quaternion rotations and scales are applied unchanged with original and browser-restored GLB groups; research-preview constraints remain unverified' } };
fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));
const run = spawnSync(require('electron'),[path.join(__dirname,'electron.cjs'),output],{stdio:'inherit'});
if (run.error || run.status!==0) throw run.error || new Error(`Assembly renderer exited ${run.status}`);
console.log(path.join(output,'report.json'));
