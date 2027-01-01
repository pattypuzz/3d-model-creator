/** Local prototype CLI. All outputs are research artifacts. */
const fs = require('node:fs');
const path = require('node:path');
const {createPrototype,loadPrototype,restoreRepresentation,prototypeStats,selectRepresentation,selectAssembly,reviseAssembly,choosePackingProfile} = require('../lib/assetPrototype');

function print(value) {
  process.stdout.write(JSON.stringify(value,null,2) + '\n');
}

function main() {
  const [command,source,target,arg,flag] = process.argv.slice(2);
  if (!source) throw new Error('Use pack, inspect, verify, select, or extract. See docs/asset-prototype.md.');
  if (command === 'pack' && target) {
    const file=path.resolve(source);
    const document=JSON.parse(fs.readFileSync(file,'utf8'));
    const representations=document.representations.map(rep=>({
      ...rep,bytes:fs.readFileSync(path.resolve(path.dirname(file),rep.path))
    }));
    const manifest=createPrototype(path.resolve(target),{assetId:document.assetId,name:document.name,representations,assemblies:document.assemblies},{chunking:choosePackingProfile(representations)});
    print({revision:manifest.revision,stats:prototypeStats(target),status:'research-only'});
    return;
  }
  if (command === 'inspect') {
    const manifest=loadPrototype(source);
    print({assetId:manifest.assetId,name:manifest.name,revision:manifest.revision,stats:prototypeStats(source),
      representations:manifest.representations.map(({id,state,role,format,hold,dependencies,validation})=>
        ({id,state,role,format,hold,dependencies,validation}))});
    return;
  }
  if (command === 'verify') {
    const manifest=loadPrototype(source);
    for (const rep of manifest.representations) restoreRepresentation(source,rep.id);
    print({revision:manifest.revision,verified:manifest.representations.length,status:'research-only'});
    return;
  }
  if (command === 'edit-assembly' && target && arg && flag) {
    const edits=JSON.parse(fs.readFileSync(arg,'utf8'));
    const revised=reviseAssembly(source,target,edits,flag);
    print({...revised.receipt,status:'research-preview'});
    return;
  }
  if (command === 'assembly' && target) {
    print(selectAssembly(source,target));
    return;
  }
  if (command === 'select' && target) {
    print(selectRepresentation(source,JSON.parse(target)));
    return;
  }
  if (command === 'extract' && target && arg && flag==='--research-preview') {
    const manifest=loadPrototype(source);
    const rep=manifest.representations.find(item=>item.id===target);
    if (!rep) throw new Error('Representation unavailable.');
    fs.writeFileSync(arg,restoreRepresentation(source,target),{flag:'wx'});
    print({file:path.resolve(arg),sha256:rep.sha256,hold:rep.hold,status:'research-preview',dependencies:rep.dependencies});
    return;
  }
  throw new Error('Invalid command or missing explicit --research-preview extraction flag.');
}

try {main();}
catch (error) {process.stderr.write(error.message+'\n');process.exitCode=1;}
