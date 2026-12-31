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
const FIELDS = ['slug','commonName','botanicalName','cultivar','category','shortDescription','visualTraits','assetIndex','quality2d','quality3d','enabled','growth','growthSource','formSource','growthEvidence.reviewIssues'];
const MAX_BYTES = 256 * 1024 * 1024;
const PAGE_SIZE = 50;
const SEARCH_TTL_MS = 5 * 60 * 1000;
let searchIndex = null;
let loadingIndex = null;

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
function normalizeGrowthReviewIssues(issues) {
  if (!Array.isArray(issues)) return [];
  const statuses = new Set(['needs-source','context-conflict','asset-identity']);
  return issues.filter(issue => issue && statuses.has(issue.status) && typeof issue.field === 'string' && issue.field.trim() && typeof issue.reason === 'string' && issue.reason.trim()).map(issue=>({
    status:issue.status,field:issue.field,reason:issue.reason,
    sourceUrls:Array.isArray(issue.sourceUrls)?issue.sourceUrls.filter(url=>typeof url==='string'&&url.startsWith('https://')):[],
    ...(typeof issue.assetId==='string'&&issue.assetId.trim()?{assetId:issue.assetId}:{}),
  }));
}
function projectDocument(doc) {
  if (!doc?.name?.startsWith(`${DOC_ROOT}/${COLLECTION}/`)) throw new Error('Unexpected catalog document.');
  const plant = fields(doc.fields);
  const slug = slugId(doc.name.slice(`${DOC_ROOT}/${COLLECTION}/`.length));
  return {
    slug, name: plant.commonName || slug, botanicalName: plant.botanicalName || '', cultivar: plant.cultivar || '', category: plant.category || '', catalogDescription: plant.shortDescription || '', visualTraits: plant.visualTraits || null,
    growth: plant.growth || null, growthSource: plant.growthSource || null, formSource: typeof plant.formSource === 'string' && plant.formSource.trim() ? plant.formSource : null, growthReviewIssues:normalizeGrowthReviewIssues(plant.growthEvidence?.reviewIssues), enabled: plant.enabled !== false, quality2d: plant.quality2d || null, quality3d: plant.quality3d || null, updateTime: doc.updateTime || null,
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
function normalizeSearch(text) {
  return String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
async function getSearchIndex(access) {
  if (searchIndex && Date.now() < searchIndex.expires) return searchIndex.entries;
  if (!loadingIndex) loadingIndex = (async () => {
    const entries = [];
    const params = new URLSearchParams({ pageSize: '1000', orderBy: '__name__' });
    for (const name of ['commonName', 'botanicalName', 'slug']) params.append('mask.fieldPaths', name);
    do {
      const result = await getJson(`${API_ROOT}/${COLLECTION}?${params}`, access);
      for (const doc of result.documents || []) {
        const plant = projectDocument(doc);
        entries.push({ slug: plant.slug, common: normalizeSearch(plant.name), botanical: normalizeSearch(plant.botanicalName), id: normalizeSearch(plant.slug) });
      }
      if (!result.nextPageToken) break;
      params.set('pageToken', result.nextPageToken);
    } while (true);
    searchIndex = { entries, expires: Date.now() + SEARCH_TTL_MS };
    return entries;
  })().finally(() => { loadingIndex = null; });
  return loadingIndex;
}

async function searchPlants(query, pageToken, access) {
  const normalized = normalizeSearch(query);
  if (!normalized) return { plants: [], nextPageToken: null };
  const words = normalized.split(' ');
  const offset = pageToken ? Number(pageToken) : 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % PAGE_SIZE !== 0) throw new Error('Invalid search page. Search again.');
  const rank = entry => entry.id === normalized ? 0 : entry.common === normalized || entry.botanical === normalized ? 1 : 2;
  const matches = (await getSearchIndex(access)).filter(entry => {
    const fields = [entry.common, entry.botanical, entry.id];
    return fields.some(field => words.every(word => field.includes(word)));
  }).sort((a,b) => rank(a) - rank(b));
  const plants = [];
  const page = matches.slice(offset, offset + PAGE_SIZE);
  // Read full asset metadata only for the current page, with bounded concurrency.
  for (let start = 0; start < page.length; start += 10) {
    plants.push(...await Promise.all(page.slice(start, start + 10).map(async entry => publicPlant(await getPlant(entry.slug, access)))));
  }
  return { plants, nextPageToken: offset + PAGE_SIZE < matches.length ? String(offset + PAGE_SIZE) : null };
}

async function listPlants({ query = '', pageToken = '' } = {}) {
  const access = await token();
  if (query.trim()) return { ...await searchPlants(query, pageToken, access), project:PROJECT, collection:COLLECTION };
  const params=maskParams(); params.set('pageSize',String(PAGE_SIZE)); params.set('orderBy','__name__');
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
  return {bytes,name:path.basename(source.object),ext:source.ext,referenceAr,metadata:{catalogRecordId:plant.slug,catalogAssetId:selected.assetId,plantName:plant.name,botanicalName:plant.botanicalName,cultivar:plant.cultivar,category:plant.category,catalogDescription:plant.catalogDescription,visualTraits:plant.visualTraits,growth:plant.growth,growthSource:plant.growthSource,formSource:plant.formSource,growthReviewIssues:plant.growthReviewIssues.filter(issue=>!issue.assetId||issue.assetId===selected.assetId),sourceUri:source.uri,sourceBucket:source.bucket,license:selected.license,catalogUpdateTime:plant.updateTime,placement:selected.placement,arSourceUri:arSource?arUri:null,arReferenceError:arError}};
}

async function readCatalogPlant(slug) { return publicPlant(await getPlant(slug,await token())); }

module.exports={listPlants,readCatalogPlant,readCatalogAsset,sourcePath,assetSource,projectDocument,normalizeGrowthReviewIssues,PROJECT,COLLECTION};
