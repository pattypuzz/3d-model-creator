/** Offline benchmark: node scripts/asset-prototype-benchmark.cjs corpus.json output [--render] [--optimize|--optimize-all].
 * corpus = { families: [{id, name, representations:[{id,state,format:'glb',path,evidence?}]}] }
 * Run --render-only with the same output to render an existing storage report; --optimize samples one GLB per family.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { createPrototype, loadPrototype, restoreRepresentation } = require('../lib/assetPrototype');
const { hash, gzipBytes, wireBytes, splitExternal } = require('./asset-prototype-bench/external.cjs');
const [corpusPath, targetPath, ...flags] = process.argv.slice(2);
if (!corpusPath || !targetPath) throw new Error('Usage: asset-prototype-benchmark.cjs CORPUS_JSON OUTPUT_DIR [--render] [--optimize]');
const output = path.resolve(targetPath);
const chunking=flags.find(flag=>flag.startsWith('--chunking='))?.split('=')[1]||'view-v1';
const reportPath = path.join(output, 'report.json');
const sum = values => [...values].reduce((total, size) => total + size, 0);
const percentile = (values, p) => [...values].sort((a,b) => a-b)[Math.ceil(values.length * p)-1];
const summary = values => ({ p50: percentile(values, .5), p95: percentile(values, .95), mean: sum(values)/values.length });
const countBytes = (resources, key) => sum([...resources.values()].map(resource => resource[key]));
const writeReport = report => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

async function main() {
  if (!flags.includes('--render-only')) {
    const corpus = JSON.parse(fs.readFileSync(corpusPath));
    if (!Array.isArray(corpus.families) || !corpus.families.length) throw new Error('Empty benchmark corpus');
    fs.mkdirSync(output, { recursive: true });
    if (fs.readdirSync(output).length) throw new Error('Benchmark output directory must be empty');
    const report = { corpus: path.resolve(corpusPath), chunking, host: { platform: os.platform(), arch: os.arch(), release: os.release(),
      cpu: os.cpus()[0]?.model, node: process.version }, methods: {
      raw: 'Original standalone artifacts; gzip -6 per object, identity fallback if smaller, for transport',
      external: 'standard glTF JSON per scene plus content-addressed exact bufferView binaries, deduplicated within family; gzip -6 per resource, identity fallback if smaller, for transport',
      prototype: 'native prototype codec and canonical manifest on disk; single stage transfer includes full manifest and distinct referenced encoded chunks',
      prototypeIdentity: 'same prototype with compression disabled, isolating deduplication and framing overhead',
      randomRequest: 'uniform representation selection with empty cache; payload only, excluding HTTP/filesystem headers and network latency',
      restoreTiming: 'wall-clock local restore including manifest validation, local file reads, decompression, hashes and assembly; warm OS cache, 5 repetitions',
      standardCollection: 'shared external glTF resources plus deduplicated complete opaque artifacts; excludes optional asset identity/evidence index',
      fidelity: 'source GLB is the reference; exact file SHA and rendered RGBA compare representation fidelity, no independent real-world photo score',
      decodedMemory: 'CPU-side unique geometry array buffers and image RGBA8 estimate; GPU allocation may differ'
    }, families: [] };
    for (let i = 0; i < corpus.families.length; i++) {
      const family = corpus.families[i];
      const dir = path.join(output, `family-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      const inputs = family.representations.map(rep => ({ ...rep, format: rep.format || 'glb',
        sourcePath: path.resolve(path.dirname(corpusPath),rep.path), bytes: fs.readFileSync(path.resolve(path.dirname(corpusPath),rep.path)) }));
      const prototype = path.join(dir, 'prototype');
      const identity = path.join(dir, 'prototype-identity');
      const start = performance.now();
      const spec = {assetId: family.id, name: family.name || family.id, representations: inputs};
      createPrototype(prototype, spec,{chunking});
      const encodeMs = performance.now() - start;
      createPrototype(identity, spec, { compress: false,chunking });
      const manifest = loadPrototype(prototype);
      const plainManifest = loadPrototype(identity);
      const manifestBytes = fs.statSync(path.join(prototype,'manifest.json')).size;
      const plainManifestBytes = fs.statSync(path.join(identity,'manifest.json')).size;
      const manifestWireBytes = wireBytes(fs.readFileSync(path.join(prototype,'manifest.json')));
      const resources = new Map();
      const standardOpaque = new Map();
      const laneResources = new Map();
      const rows = [];
      for (let j = 0; j < inputs.length; j++) {
        const rep = inputs[j];
        const outputKey = `${i}-${j}`;
        const originalSha = hash(rep.bytes);
        const durations = [];
        let restored;
        for (let k = 0; k < 5; k++) {
          const t = performance.now();
          restored = restoreRepresentation(prototype, rep.id);
          durations.push(performance.now() - t);
        }
        if (!restored.equals(rep.bytes) || hash(restored) !== originalSha) throw new Error(`Failed exact restoration: ${family.id}/${rep.id}`);
        const plain = restoreRepresentation(identity, rep.id);
        if (!plain.equals(rep.bytes)) throw new Error(`Failed identity restoration: ${family.id}/${rep.id}`);
        const record = manifest.representations.find(r => r.id === rep.id);
        const chunks = [...new Set(record.chunks.map(chunk => chunk.hash))];
        const row = { id: rep.id, state: rep.state, format: rep.format, sourcePath: rep.sourcePath, evidence: rep.evidence,
          outputKey, sourceSha256: originalSha, restoredSha256: hash(restored), exact: true, rawBytes: rep.bytes.length,
          rawGzipBytes: gzipBytes(rep.bytes), rawWireBytes: wireBytes(rep.bytes), prototypeWireRequestBytes: manifestWireBytes + sum(chunks.map(h => manifest.blobs[h].encodedBytes)), prototypeRequestBytes: manifestBytes + sum(chunks.map(h => manifest.blobs[h].encodedBytes)),
          identityRequestBytes: plainManifestBytes + sum(chunks.map(h => plainManifest.blobs[h].encodedBytes)),
          prototypeRequestObjects: chunks.length + 1, restoreMs: summary(durations), restoreSamplesMs: durations };
        const restoredPath = path.join(dir, `${j}-restored.${rep.format}`);
        fs.writeFileSync(restoredPath, restored);
        if (rep.format === 'glb') {
          row.renderFiles = { raw: rep.sourcePath, prototype: restoredPath };
          try {
            const ext = splitExternal(rep.bytes, path.join(dir,'external'),String(j));
            for (const [digest, resource] of ext.resources) resources.set(digest,resource);
            laneResources.set(rep.id, ext.resources);
            row.external = { metadataBytes: ext.metadataBytes, metadataGzipBytes: ext.metadataGzipBytes, metadataWireBytes: ext.metadataWireBytes,
              requestWireBytes: ext.metadataWireBytes + countBytes(ext.resources,'wireBytes'),
              requestBytes: ext.metadataBytes + countBytes(ext.resources,'bytes'),
              requestGzipBytes: ext.metadataGzipBytes + countBytes(ext.resources,'gzipBytes'), requestObjects: ext.resources.size+1 };
            row.renderFiles.external = ext.target;
          } catch(error) { row.external = {error: String(error)}; }
        } else {
          standardOpaque.set(originalSha, {bytes: rep.bytes.length, gzipBytes: row.rawGzipBytes, wireBytes: row.rawWireBytes});
        }
        rows.push(row);
        console.log(`${family.id}/${rep.id}: ${row.rawBytes} bytes, exact ${originalSha.slice(0,12)}`);
      }
      const extRows = rows.filter(r => r.external && !r.external.error);
      const totals = { raw: {bytes: sum(rows.map(r=>r.rawBytes)), gzipBytes:sum(rows.map(r=>r.rawGzipBytes)), wireBytes:sum(rows.map(r=>r.rawWireBytes)),
        randomRequestBytes: summary(rows.map(r=>r.rawBytes)), randomRequestGzipBytes: summary(rows.map(r=>r.rawGzipBytes)), randomRequestWireBytes: summary(rows.map(r=>r.rawWireBytes)) },
      prototype: { bytes: manifestBytes + sum(Object.values(manifest.blobs).map(blob=>blob.encodedBytes)), manifestBytes,
        blobs: Object.keys(manifest.blobs).length, encodeMs, manifestWireBytes,
        wireBytes: manifestWireBytes + sum(Object.values(manifest.blobs).map(blob=>blob.encodedBytes)), randomRequestWireBytes: summary(rows.map(r=>r.prototypeWireRequestBytes)), randomRequestBytes: summary(rows.map(r=>r.prototypeRequestBytes)),
        restoreMs: summary(rows.flatMap(r=>r.restoreSamplesMs)) },
      prototypeIdentity: { bytes: plainManifestBytes + sum(Object.values(plainManifest.blobs).map(blob=>blob.encodedBytes)),
        manifestBytes: plainManifestBytes, randomRequestBytes: summary(rows.map(r=>r.identityRequestBytes)) } };
      if (extRows.length && extRows.length === rows.filter(r=>r.format === 'glb').length) totals.externalGLBOnly = { bytes: countBytes(resources,'bytes') + sum(extRows.map(r=>r.external.metadataBytes)),
        wireBytes: countBytes(resources,'wireBytes') + sum(extRows.map(r=>r.external.metadataWireBytes)),
        gzipBytes: countBytes(resources,'gzipBytes') + sum(extRows.map(r=>r.external.metadataGzipBytes)),
        metadataBytes: sum(extRows.map(r=>r.external.metadataBytes)), blobs: resources.size,
        randomRequestBytes: summary(extRows.map(r=>r.external.requestBytes)), randomRequestGzipBytes: summary(extRows.map(r=>r.external.requestGzipBytes)), randomRequestWireBytes: summary(extRows.map(r=>r.external.requestWireBytes)) };
      if (extRows.length === rows.filter(r=>r.format === 'glb').length) totals.standardCollection = {
        bytes: (totals.externalGLBOnly?.bytes || 0) + countBytes(standardOpaque, 'bytes'),
        wireBytes: (totals.externalGLBOnly?.wireBytes || 0) + countBytes(standardOpaque, 'wireBytes'),
        randomRequestBytes: summary(rows.map(r=>r.external?.requestBytes || r.rawBytes)),
        randomRequestWireBytes: summary(rows.map(r=>r.external?.requestWireBytes || r.rawWireBytes)) };
      totals.formatLanes = Object.fromEntries([...new Set(rows.map(r=>r.format))].map(format=>{
        const subset = rows.filter(r=>r.format === format);
        const hashes = [...new Set(manifest.representations.filter(r=>r.format===format).flatMap(r=>r.chunks.map(c=>c.hash)))];
        const laneBlobs = new Map();
        for (const r of subset) {
          if (format === 'glb') { for (const [k,v] of laneResources.get(r.id) || []) laneBlobs.set(k,v); }
          else laneBlobs.set(r.sourceSha256,standardOpaque.get(r.sourceSha256));
        }
        return [format, {count: subset.length, rawBytes:sum(subset.map(r=>r.rawBytes)), rawWireBytes:sum(subset.map(r=>r.rawWireBytes)),
          prototypeBlobBytes:sum(hashes.map(h=>manifest.blobs[h].encodedBytes)),
          rawRandomRequestBytes:summary(subset.map(r=>r.rawBytes)), rawRandomRequestWireBytes:summary(subset.map(r=>r.rawWireBytes)),
          prototypeRandomRequestBytes:summary(subset.map(r=>r.prototypeRequestBytes)), prototypeRandomRequestWireBytes:summary(subset.map(r=>r.prototypeWireRequestBytes)),
          standardCollectionBytes: format === 'glb' && subset.some(r=>r.external.error) ? null : countBytes(laneBlobs,'bytes') + sum(subset.map(r=>r.external?.metadataBytes || 0)),
          standardCollectionWireBytes: format === 'glb' && subset.some(r=>r.external.error) ? null : countBytes(laneBlobs,'wireBytes') + sum(subset.map(r=>r.external?.metadataWireBytes || 0)),
          standardRandomRequestBytes: subset.some(r=>r.external?.error) ? null : summary(subset.map(r=>r.external?.requestBytes || r.rawBytes)),
          standardRandomRequestWireBytes: subset.some(r=>r.external?.error) ? null : summary(subset.map(r=>r.external?.requestWireBytes || r.rawWireBytes)) }];
      }));
      // The full family manifest is reported once above. Format lanes measure only the referenced encoded blobs.
      report.families.push({ id: family.id, name: family.name, totals, representations: rows });
      writeReport(report);
    }
  }
  if (flags.includes('--optimize') || flags.includes('--optimize-all')) {
    // The app's existing lossy real-time derivative is a separate comparison.
    // A mature scene (or first GLB) from each family bounds the optional run cost.
    const optimizeGlb = (await import('../lib/optimize.mjs')).optimizeGlb;
    const report = JSON.parse(fs.readFileSync(reportPath));
    report.methods.optimized = 'existing app optimizeGlb defaults: geometry simplification, texture resizing, quantization and Meshopt compression; sampled derivative, pixel errors measured against raw, exact equality not required';
    for (const [index,family] of report.families.entries()) {
      const glbs = family.representations.filter(rep=>rep.format==='glb');
      const mature = glbs.find(rep=>/mature/i.test(`${rep.id} ${JSON.stringify(rep.state)}`)) || glbs[0];
      const sample = flags.includes('--optimize-all') ? glbs : [mature].filter(Boolean);
      for (const rep of sample) {
        try {
          const raw = fs.readFileSync(rep.sourcePath);
          if (hash(raw)!==rep.sourceSha256) throw new Error('Input SHA changed since storage benchmark');
          const started = performance.now();
          const optimized = await optimizeGlb(raw);
          const optimizedPath = path.join(output,`family-${index}`, `${rep.outputKey}-optimized.glb`);
          fs.writeFileSync(optimizedPath,optimized.bytes);
          rep.optimized = {...optimized.after, gzipBytes:gzipBytes(optimized.bytes), wireBytes:wireBytes(optimized.bytes),
            before:optimized.before, optimizationMs:performance.now()-started};
          rep.renderFiles.optimized = optimizedPath;
        } catch(error) { rep.optimized = {error:String(error)}; }
      }
      const successes = sample.filter(rep=>rep.optimized && !rep.optimized.error);
      family.totals.optimizedSample = { attempted:sample.length, successful:successes.length, totalGlbs:glbs.length,
        rawBytes:sum(successes.map(rep=>rep.rawBytes)), rawWireBytes:sum(successes.map(rep=>rep.rawWireBytes)),
        optimizedBytes:sum(successes.map(rep=>rep.optimized.bytes)), optimizedWireBytes:sum(successes.map(rep=>rep.optimized.wireBytes)) };
      writeReport(report);
    }
  }
  if (flags.includes('--detail')) {
    const report=JSON.parse(fs.readFileSync(reportPath,'utf8'));
    const {optimizeGlb}=await import('../lib/optimize.mjs');
    report.methods.detail='Opt-in conservative optimizer: preserve full texture source, no flatten/join, locked borders and protected animated meshes. Rendered pixel errors measured against original; exact equality is not required for this derivative.';
    for (const [index,family] of report.families.entries()) {
      const glbs=family.representations.filter(rep=>rep.format==='glb');
      const sample=glbs.find(rep=>/mature/i.test(rep.id+' '+JSON.stringify(rep.state)))||glbs[0];
      if (!sample) continue;
      const raw=fs.readFileSync(sample.sourcePath);
      if (hash(raw)!==sample.sourceSha256) throw new Error('Detail source changed since baseline.');
      const started=performance.now();
      const optimized=await optimizeGlb(raw,{detailPreserving:true});
      const file=path.join(output,'family-'+index,sample.outputKey+'-detail.glb');
      fs.writeFileSync(file,optimized.bytes);
      sample.detailPreserving={...optimized.after,before:optimized.before,wireBytes:wireBytes(optimized.bytes),
        optimizationMs:performance.now()-started,detail:optimized.detail};
      sample.renderFiles.detail=file;
      writeReport(report);
    }
  }
  if (flags.includes('--render') || flags.includes('--render-only')) {
    const run = spawnSync(require('electron'), [path.join(__dirname,'asset-prototype-bench','electron.cjs'),output,...(flags.includes('--render-all') ? ['--render-all'] : [])], {stdio:'inherit'});
    if (run.error || run.status !== 0) throw run.error || new Error(`Rendering exited ${run.status}`);
  }
  console.log(reportPath);
}
main().catch(error=>{console.error(error);process.exitCode=1});
