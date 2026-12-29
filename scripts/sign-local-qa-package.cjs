/** Ad-hoc seal an explicitly selected isolated macOS QA bundle; no certificates or installation. */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const source = process.argv[2];
if (!source || process.platform !== 'darwin') throw new Error('Pass an isolated macOS QA app bundle.');
const bundle = fs.realpathSync(source);
const scratch = fs.realpathSync(path.join(require('node:os').homedir(),'Developer','_out'));
function insideBundle(file) {
  const resolved=fs.realpathSync(file);
  if (!resolved.startsWith(bundle+path.sep)) throw new Error(`External bundle link: ${file}`);
  return resolved;
}
if (!bundle.startsWith(scratch + path.sep) || path.basename(bundle) !== '3D Model Creator.app' ||
    !fs.statSync(insideBundle(path.join(bundle,'Contents','Resources','app.asar'))).isFile() ||
    !fs.statSync(insideBundle(path.join(bundle,'Contents','MacOS','3D Model Creator'))).isFile()) {
  throw new Error('Select a packaged 3D Model Creator.app in Developer/_out.');
}
function verifyBundleLinks(directory) {
  for (const entry of fs.readdirSync(directory,{withFileTypes:true})) {
    const file=path.join(directory,entry.name);
    if (entry.isSymbolicLink()) insideBundle(file);
    else if (entry.isDirectory()) verifyBundleLinks(file);
  }
}
verifyBundleLinks(bundle);
execFileSync('/usr/bin/codesign',['--force','--deep','--sign','-',bundle],{stdio:'inherit'});
execFileSync('/usr/bin/codesign',['--verify','--deep','--strict','--verbose=2',bundle],{stdio:'inherit'});
