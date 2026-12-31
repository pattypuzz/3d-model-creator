/** Compare optional lossless chunking profiles at matched gzip level and exact bytes. */
const fs = require('node:fs');
const path = require('node:path');
const {gzipSync} = require('node:zlib');
const {performance} = require('node:perf_hooks');
const {createPrototype,restoreRepresentation,prototypeStats} = require('../lib/assetPrototype');
const [corpusPath, baselinePath, destination, ...profiles] = process.argv.slice(2);
if (!corpusPath || !baselinePath || !destination || !profiles.length) {
  throw new Error('Usage: asset-prototype-optimization.cjs corpus.json baseline-report.json NEW_OUTPUT profile...');
}
const corpus=JSON.parse(fs.readFileSync(corpusPath));
const baseline=JSON.parse(fs.readFileSync(baselinePath));
fs.mkdirSync(destination,{recursive:true});
if (fs.readdirSync(destination).length) throw new Error('Optimization output must be empty.');
const report={comparison:'All required original bytes, same gzip-6/identity, per-family sharing; existing baseline report counts shared glTF and whole opaque payloads.',profiles:[]};
const write=()=>fs.writeFileSync(path.join(destination,'optimization.json'),JSON.stringify(report,null,2));
for (const profile of profiles) {
  const experiment={profile,families:[]};
  report.profiles.push(experiment);
  for (const [index,family] of corpus.families.entries()) {
    const originals=family.representations.map(rep=>({
      ...rep,bytes:fs.readFileSync(path.resolve(path.dirname(corpusPath),rep.path))
    }));
    const directory=path.join(destination,profile,'family-'+index);
    const start=performance.now();
    const manifest=createPrototype(directory,{assetId:family.id,name:family.name,representations:originals},{chunking:profile});
    const buildMs=performance.now()-start;
    const stats=prototypeStats(directory);
    const manifestContents=fs.readFileSync(path.join(directory,'manifest.json'));
    const manifestWireBytes=Math.min(manifestContents.length,gzipSync(manifestContents,{level:6,mtime:0}).length);
    const wireBytes=stats.encodedBytes+manifestWireBytes;
    const rows=[];
    for (const rep of originals) {
      const before=performance.now();
      const restored=restoreRepresentation(directory,rep.id);
      const elapsed=performance.now()-before;
      if (!restored.equals(rep.bytes)) throw new Error('Exact restoration failed: '+family.id+'/'+rep.id);
      const chunks=new Set(manifest.representations.find(row=>row.id===rep.id).chunks.map(chunk=>chunk.hash));
      const requestedBytes=manifestWireBytes+[...chunks].reduce((total,hash)=>total+manifest.blobs[hash].encodedBytes,0);
      rows.push({id:rep.id,format:rep.format,exact:true,rawBytes:rep.bytes.length,requestedBytes,requestCount:chunks.size+1,restoreMs:elapsed});
    }
    const comparison=baseline.families.find(row=>row.id===family.id)?.totals;
    if (!comparison) throw new Error('Missing baseline for '+family.id);
    experiment.families.push({id:family.id,stats,manifestWireBytes,wireBytes,buildMs,
      priorPrototypeWireBytes:comparison.prototype.wireBytes,standardCollectionWireBytes:comparison.standardCollection?.wireBytes,
      rows});
    console.log(profile,family.id,wireBytes,comparison.prototype.wireBytes);
    write();
  }
}
console.log('Exact optional profile comparisons complete');
