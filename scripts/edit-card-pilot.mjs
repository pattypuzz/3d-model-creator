/** Actual geometry experiment for renderer-specific single-triangle analytic cards. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { compileCardGeometry } from '../lib/editCardGeometry.mjs';

const [manifestPath, target] = process.argv.slice(2);
if (!manifestPath || !target) throw new Error('Usage: edit-card-pilot.mjs COMPILED_RENDER_MANIFEST.json NEW_OUTPUT');
const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
const output = path.resolve(target);
await fs.mkdir(output, { recursive:true });
if ((await fs.readdir(output)).length) throw new Error('Output directory must be empty');
const digest = data => createHash('sha256').update(data).digest('hex');
const stats = bytes => ({ sha256:digest(bytes), bytes:bytes.length, wireBytes:Math.min(bytes.length,gzipSync(bytes,{level:6}).length) });
const report = { status:'research-only-custom-renderer', models:[] };
const next = { ...manifest, resolution:512, viewSet:'all', models:[] };
for (const entry of manifest.models) {
  const reference = await fs.readFile(entry.reference);
  const candidate = await compileCardGeometry(reference);
  if (candidate.receipt.sourceSHA256 !== digest(reference)) throw new Error('Compiler source digest mismatch');
  const result = { id:entry.id, reference:stats(reference), candidate:stats(candidate.bytes), receipt:candidate.receipt };
  report.models.push(result);
  if (candidate.receipt.removedTriangles > 0) {
    const file = path.join(output, entry.id + '.morphiv-card.glb');
    await fs.writeFile(file,candidate.bytes);
    next.models.push({ ...entry, profiles:[{id:'analytic-card-custom-renderer',file,analyticCards:true}] });
  }
  await fs.writeFile(path.join(output,'card-compile-receipt.json'),JSON.stringify(report,null,2));
  await fs.writeFile(path.join(output,'render-manifest.json'),JSON.stringify(next,null,2));
  console.log('CARDS',entry.id,candidate.receipt.removedTriangles,'triangles removed');
}
console.log('CUSTOM RENDER CASES',next.models.length);
