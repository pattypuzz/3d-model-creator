/** Actual geometry experiment for renderer-specific single-triangle analytic cards. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { compileCardGeometry } from '../lib/editCardGeometry.mjs';

const [manifestPath, target, ...requestedProfiles] = process.argv.slice(2);
const profiles = requestedProfiles.length ? requestedProfiles : ['strict'];
if (profiles.some(profile=>!['strict','bounded','bounded-fit'].includes(profile)) || new Set(profiles).size!==profiles.length) throw new Error('Invalid analytic card profiles');
if (!manifestPath || !target) throw new Error('Usage: edit-card-pilot.mjs COMPILED_RENDER_MANIFEST.json NEW_OUTPUT');
const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
const output = path.resolve(target);
await fs.mkdir(output, { recursive:true });
if ((await fs.readdir(output)).length) throw new Error('Output directory must be empty');
const digest = data => createHash('sha256').update(data).digest('hex');
const stats = bytes => ({ sha256:digest(bytes), bytes:bytes.length, wireBytes:Math.min(bytes.length,gzipSync(bytes,{level:6}).length) });
const report = { status:'research-only-custom-renderer', models:[] };
const next = { ...manifest, resolution:512, viewSet:profiles.includes('strict')?'all':'challenge', models:[] };
for (const entry of manifest.models) {
  const reference = await fs.readFile(entry.reference);
  const entryProfiles=[];
  for (const profile of profiles) {
    const candidate = await compileCardGeometry(reference,{profile});
    if (candidate.receipt.sourceSHA256 !== digest(reference)) throw new Error('Compiler source digest mismatch');
    const result = { id:entry.id, profile, reference:stats(reference), candidate:stats(candidate.bytes), receipt:candidate.receipt };
    report.models.push(result);
    if (candidate.receipt.removedTriangles > 0) {
      const file = path.join(output, entry.id + '-' + profile + '.morphiv-card.glb');
      await fs.writeFile(file,candidate.bytes);
      entryProfiles.push({id:'analytic-card-'+profile,file,analyticCards:true});
    }
    console.log('CARDS',entry.id,profile,candidate.receipt.removedTriangles,'triangles removed');
  }
  if (entryProfiles.length) next.models.push({ ...entry, profiles:entryProfiles });
  await fs.writeFile(path.join(output,'card-compile-receipt.json'),JSON.stringify(report,null,2));
  await fs.writeFile(path.join(output,'render-manifest.json'),JSON.stringify(next,null,2));
}
console.log('CUSTOM RENDER CASES',next.models.length);
