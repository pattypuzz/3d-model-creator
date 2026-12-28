/** Read-only operator connection to the clean iScape catalog hub. No production or Parse endpoint. */
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const run = promisify(execFile);
const PROJECT = 'iscape-ai-suite-dev';
const COLLECTION = 'pilot_catalogPlants';
const DOC_ROOT = `projects/${PROJECT}/databases/(default)/documents`;
const API_ROOT = `https://firestore.googleapis.com/v1/${DOC_ROOT}`;
const BUCKETS = new Set(['iscape-ai-suite-training', 'iscape-ai-suite-dev.firebasestorage.app']);
const FIELDS = ['slug','commonName','botanicalName','cultivar','category','shortDescription','visualTraits','assetIndex','quality2d','quality3d','enabled','growth','growthSource'];
const MAX_BYTES = 256 * 1024 * 1024;

async function token() {
  for (const cli of ['/opt/homebrew/bin/gcloud', '/usr/local/bin/gcloud', 'gcloud']) {
    try {
      const { stdout } = await run(cli, ['auth', 'application-default', 'print-access-token', '--quiet'], { timeout: 20000, maxBuffer: 32768, windowsHide: true });
      if (stdout.trim()) return stdout.trim();
    } catch (error) {
      if (error.code !== 'ENOENT') break;
    }
  }
  throw new Error('Catalog access requires authorized Google Application Default Credentials for the playground project.');
}

function value(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(value);
  if ('mapValue' in v) return fields(v.mapValue.fields);
  return null;
}
function fields(values = {}) { return Object.fromEntries(Object.entries(values).map(([key, item]) => [key, value(item)])); }
function slugId(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,199}$/i.test(slug)) throw new Error('Enter the exact catalog plant slug.');
  return slug;
}
function sourcePath(uri) {
  if (typeof uri !== 'string') return null;
  if (uri.startsWith('gs://')) {
    const split = uri.slice(5).indexOf('/');
    if (split < 1) return null;
    const bucket = uri.slice(5, split + 5), object = uri.slice(split + 6);
    return BUCKETS.has(bucket) && object ? { bucket, object } : null;
  }
  try {
    const url = new URL(uri);
    if (url.protocol !== 'https:' || url.hostname !== 'storage.googleapis.com' || url.port || url.username || url.password || url.search || url.hash) return null;
    const split = url.pathname.indexOf('/', 1);
    if (split < 0) return null;
    const bucket = url.pathname.slice(1, split), object = decodeURIComponent(url.pathname.slice(split + 1));
    return BUCKETS.has(bucket) && object ? { bucket, object } : null;
  } catch { return null; }
}
function assetSource(asset) {
  // Prefer the catalog's actual served file; a training-bucket storage path is only a fallback when no URL is recorded.
  const candidates = asset.kind === 'model3d' ? [asset.model?.glbUrl, asset.url, asset.model?.glbPath, asset.storagePath] : [asset.url, asset.storagePath];
  for (const uri of candidates) {
    const source = sourcePath(uri);
    if (!source) continue;
    const ext = path.extname(source.object).toLowerCase();
    if (asset.kind === 'model3d' ? ext !== '.glb' : !['.png','.jpg','.jpeg','.webp'].includes(ext)) continue;
    return { ...source, uri, ext };
  }
  return null;
}
function projectDocument(doc) {
  if (!doc?.name?.startsWith(`${DOC_ROOT}/${COLLECTION}/`)) throw new Error('Unexpected catalog document.');
  const plant = fields(doc.fields);
  const slug = slugId(doc.name.slice(`${DOC_ROOT}/${COLLECTION}/`.length));
  return {
    slug, name: plant.commonName || slug, botanicalName: plant.botanicalName || '', cultivar: plant.cultivar || '', category: plant.category || '', catalogDescription: plant.shortDescription || '', visualTraits: plant.visualTraits || null,
    growth: plant.growth || null, growthSource: plant.growthSource || null, enabled: plant.enabled !== false, quality2d: plant.quality2d || null, quality3d: plant.quality3d || null, updateTime: doc.updateTime || null,
    assets: (Array.isArray(plant.assetIndex) ? plant.assetIndex : []).filter(a => a && typeof a.assetId === 'string' && ['cutout','model3d'].includes(a.kind)).map(a => ({
      assetId:a.assetId, kind:a.kind, variant:a.variant || null, primary:a.primary === true, source:a.source || null, license:a.license || null, commercial:a.usableCommercial === true, quality:a.quality || null, placement:a.placement || null,
      available: Boolean(assetSource(a)) && a.usableCommercial === true && a.license === 'owned',
      hasAr: Boolean(sourcePath(a.model?.arUsdzPath)),
      asset: a,
    })),
  };
}
async function getJson(url, access, options = {}) {
  const response = await fetch(url, { ...options, redirect:'error', signal:AbortSignal.timeout(25000), headers:{ Authorization:`Bearer ${access}`, ...(options.headers || {}) } });
  if (!response.ok) throw new Error(`Catalog read failed (HTTP ${response.status}). Check playground access.`);
  return response.json();
}
function maskParams() {
  const query = new URLSearchParams();
  FIELDS.forEach(field => query.append('mask.fieldPaths',field));
  return query;
}
function publicPlant(plant) {
  return { ...plant, assets:plant.assets.map(({ asset, ...display })=>display) };
}
async function getPlant(slug, access) {
  const doc = await getJson(`${API_ROOT}/${COLLECTION}/${encodeURIComponent(slugId(slug))}?${maskParams()}`,access);
  return projectDocument(doc);
}
async function listPlants({ query = '', pageToken = '' } = {}) {
  const access = await token();
  if (query.trim()) return { plants:[publicPlant(await getPlant(query.trim().toLowerCase(),access))], nextPageToken:null, project:PROJECT, collection:COLLECTION };
  const params=maskParams(); params.set('pageSize','50'); params.set('orderBy','__name__');
  if (pageToken) params.set('pageToken',String(pageToken));
  const result=await getJson(`${API_ROOT}/${COLLECTION}?${params}`,access);
  return { plants:(result.documents || []).map(doc=>publicPlant(projectDocument(doc))),nextPageToken:result.nextPageToken||null,project:PROJECT,collection:COLLECTION };
}
async function download(source, access) {
  const url=`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(source.bucket)}/o/${encodeURIComponent(source.object)}?alt=media`;
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(60000),headers:{Authorization:`Bearer ${access}`}});
  if (!response.ok) throw new Error(`Catalog asset read failed (HTTP ${response.status}).`);
  if (Number(response.headers.get('content-length'))>MAX_BYTES) throw new Error('Asset exceeds the 256 MB local limit.');
  const chunks=[];let length=0;
  for await(const chunk of response.body){length+=chunk.length;if(length>MAX_BYTES)throw new Error('Asset exceeds the 256 MB local limit.');chunks.push(Buffer.from(chunk));}
  return Buffer.concat(chunks);
}
async function readCatalogAsset(slug, assetId) {
  const access=await token();
  const plant=await getPlant(slug,access);
  const selected=plant.assets.find(a=>a.assetId===assetId);
  if (!selected?.available || !plant.enabled) throw new Error('Select an owned, commercially usable asset from the authorized catalog buckets.');
  const source=assetSource(selected.asset);
  const bytes=await download(source,access);
  const arUri=selected.asset.model?.arUsdzPath;
  const arSource=sourcePath(arUri);
  let referenceAr=null,arError=null;
  if(arSource&&path.extname(arSource.object).toLowerCase()==='.usdz'){
    try{referenceAr=await download(arSource,access);if(referenceAr.length<4||referenceAr.readUInt32LE(0)!==0x04034b50)throw new Error('Invalid reference USDZ package.');}catch(error){referenceAr=null;arError=error.message;}
  }
  return {bytes,name:path.basename(source.object),ext:source.ext,referenceAr,metadata:{catalogRecordId:plant.slug,catalogAssetId:selected.assetId,plantName:plant.name,botanicalName:plant.botanicalName,cultivar:plant.cultivar,category:plant.category,catalogDescription:plant.catalogDescription,visualTraits:plant.visualTraits,growth:plant.growth,growthSource:plant.growthSource,sourceUri:source.uri,sourceBucket:source.bucket,license:selected.license,catalogUpdateTime:plant.updateTime,placement:selected.placement,arSourceUri:arSource?arUri:null,arReferenceError:arError}};
}

module.exports={listPlants,readCatalogAsset,sourcePath,assetSource,projectDocument,PROJECT,COLLECTION};
