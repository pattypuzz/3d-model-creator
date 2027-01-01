// Platform-neutral reader for the experimental asset manifest.
// Works in secure browser contexts, workers and Node's Web API runtime.
const HASH = /^[a-f0-9]{64}$/;
const validHash = value => typeof value === 'string' && HASH.test(value);
const validLabel = value => typeof value === 'string' && value.length > 0 && value.length <= 4096;
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_CHUNKS = 100000;
const MAX_REPRESENTATIONS = 512;
const FORMATS = new Set(['glb','gltf','usd','usda','usdc','usdz','dae','fbx','obj','mtl','ply','stl','abc','blend','reality',
  '3mf','step','iges','ifc','png','jpg','jpeg','webp','ktx2','exr','bin','json']);
const CHUNK_KINDS=new Set(['header','chunk-header','json','bufferView','gap','opaque-chunk','opaque','archive-metadata','archive-payload']);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function byteCount(value, max = MAX_BYTES) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function canonical(value, depth = 0) {
  check(depth <= 32, 'Manifest metadata is too deeply nested.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    check(value.length <= MAX_CHUNKS, 'Manifest array exceeds the limit.');
    return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']';
  }
  check(value && typeof value === 'object', 'Invalid JSON metadata.');
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}';
}

async function digest(bytes) {
  check(globalThis.crypto?.subtle, 'Secure-context SHA-256 is required.');
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readBounded(stream, limit) {
  const pieces = [];
  const reader = stream.getReader();
  let total = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      total += value.byteLength;
      check(total <= limit, 'Decoded or transferred resource exceeded its limit.');
      pieces.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    bytes.set(piece, offset);
    offset += piece.byteLength;
  }
  return bytes;
}

async function decodeBlob(record, received, expectedHash) {
  check(received instanceof Uint8Array && received.byteLength === record.encodedBytes &&
    await digest(received) === record.encodedSha256, 'Encoded resource integrity check failed.');
  let bytes = received;
  if (record.codec !== 'identity') {
    check(record.codec === 'gzip' || record.codec === 'brotli', 'Unsupported resource codec.');
    check(typeof DecompressionStream === 'function', 'Compressed resource decoder unavailable.');
    let transform;
    try { transform = new DecompressionStream(record.codec); }
    catch { throw new Error('This platform cannot decode ' + record.codec + ' resources.'); }
    bytes = await readBounded(new Blob([received]).stream().pipeThrough(transform), record.rawBytes);
  }
  check(bytes.byteLength === record.rawBytes && await digest(bytes) === expectedHash,
    'Decoded resource integrity check failed.');
  return bytes;
}

export async function openAssetPrototype(manifestBytes, readBlob) {
  check(manifestBytes instanceof Uint8Array && manifestBytes.byteLength <= MAX_MANIFEST,
    'Manifest exceeds the size limit.');
  check(typeof readBlob === 'function', 'A resource reader is required.');
  const manifest = JSON.parse(decoder.decode(manifestBytes));
  check(manifest?.schema === 'iscape-asset-prototype-v1' && manifest.version === 1 && (manifest.chunking===undefined || ['view-v1','cdc-v1','hybrid-v1','physical-hybrid-v1', 'physical-hybrid-v2'].includes(manifest.chunking)) &&
    validLabel(manifest.assetId) && validLabel(manifest.name) &&
    validHash(manifest.revision) && Array.isArray(manifest.representations) &&
    manifest.representations.length > 0 && manifest.representations.length <= MAX_REPRESENTATIONS &&
    manifest.blobs && !Array.isArray(manifest.blobs) && typeof manifest.blobs === 'object',
  'Invalid asset manifest.');
  const {revision, ...metadata} = manifest;
  check(await digest(encoder.encode(canonical(metadata))) === revision, 'Manifest revision integrity check failed.');
  check(Object.keys(manifest.blobs).length <= MAX_CHUNKS, 'Too many resources.');
  check(decoder.decode(manifestBytes) === canonical(manifest) + '\n', 'Manifest is not canonical.');
  const ids = new Set();
  const referenced = new Set();
  const links = [];
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const nonblank = value => validLabel(value) && value.trim().length > 0;
  for (const [hash, blob] of Object.entries(manifest.blobs)) {
    check(validHash(hash) && byteCount(blob?.rawBytes) && blob.rawBytes > 0 && byteCount(blob?.encodedBytes) && blob.encodedBytes > 0 &&
      validHash(blob?.encodedSha256) && ['identity', 'gzip', 'brotli'].includes(blob?.codec) &&
      (blob.codec === 'identity' ? blob.rawBytes === blob.encodedBytes && hash === blob.encodedSha256 : blob.encodedBytes < blob.rawBytes),
    'Invalid resource record.');
  }
  for (const rep of manifest.representations) {
    check(validLabel(rep.id) && !ids.has(rep.id) && validLabel(rep.role) &&
      (validLabel(rep.state) || rep.state && typeof rep.state === 'object' && !Array.isArray(rep.state)) &&
      (nonblank(rep.hold) || record(rep.hold) && nonblank(rep.hold.status) && nonblank(rep.hold.reason)) && FORMATS.has(rep.format) && rep.validation === (rep.format === 'glb' ? 'glb-layout' : 'opaque-byte-integrity') &&
      Array.isArray(rep.dependencies) && rep.dependencies.length <= MAX_REPRESENTATIONS && record(rep.evidence) && ['source','quality','semanticProvenance','animationProvenance'].every(key => Object.hasOwn(rep.evidence,key)) &&
      rep.byteProvenance === 'exact-input' && byteCount(rep.rawBytes) && validHash(rep.sha256) &&
      Array.isArray(rep.chunks) && rep.chunks.length > 0 && rep.chunks.length <= MAX_CHUNKS,
    'Invalid representation.');
    ids.add(rep.id);
    const uris = new Set();
    for (const link of rep.dependencies) {
      check(record(link) && validLabel(link.uri) && validLabel(link.representationId) && link.representationId !== rep.id, 'Invalid dependency link.');
      const uri = decodeURIComponent(link.uri);
      check(!uri.startsWith('/') && !/[\\:\u0000-\u001f?#]/.test(uri) &&
        uri.split('/').every(part => part && part !== '.' && part !== '..') && !uris.has(uri), 'Unsafe dependency link.');
      uris.add(uri); links.push(link.representationId);
    }
    let total = 0;
    for (const chunk of rep.chunks) {
      check(record(chunk) && validHash(chunk.hash) && CHUNK_KINDS.has(chunk.kind) && Object.hasOwn(manifest.blobs, chunk.hash), 'Unknown resource.');
      referenced.add(chunk.hash);
      total += manifest.blobs[chunk.hash].rawBytes;
      check(total <= rep.rawBytes, 'Invalid representation length.');
    }
    check(total === rep.rawBytes, 'Representation is incomplete.');
  }
  check(links.every(id => ids.has(id)) && referenced.size === Object.keys(manifest.blobs).length, 'Missing dependency or unreferenced resource.');
  const assemblies=manifest.assemblies === undefined ? [] : manifest.assemblies;
  check(Array.isArray(assemblies) && assemblies.length<=MAX_REPRESENTATIONS,'Invalid assemblies.');
  const assemblyIds=new Set();
  const vector=(value,count)=>Array.isArray(value) && value.length===count && value.every(Number.isFinite);
  const assemblyKeys = new Set(['id','name','units','instances','constraints','evidence']);
  const instanceKeys = new Set(['id','representationId','translationM','rotationQuaternion','scale','role','evidence']);
  for (const assembly of assemblies) {
    check(record(assembly) && Object.keys(assembly).every(key => assemblyKeys.has(key)) &&
      (assembly.name === undefined || validLabel(assembly.name)) && validLabel(assembly.id) && !assemblyIds.has(assembly.id) && assembly.units==='m' &&
      Array.isArray(assembly.instances) && assembly.instances.length>0 && assembly.instances.length<=MAX_CHUNKS &&
      Array.isArray(assembly.constraints) && assembly.constraints.length<=MAX_CHUNKS,'Invalid or duplicate assembly.');
    assemblyIds.add(assembly.id);
    const instanceIds=new Set();
    for (const instance of assembly.instances) {
      check(record(instance) && Object.keys(instance).every(key => instanceKeys.has(key)) &&
        (instance.role === undefined || validLabel(instance.role)) && validLabel(instance.id) && !instanceIds.has(instance.id) && ids.has(instance.representationId) &&
        vector(instance.translationM,3) && vector(instance.rotationQuaternion,4) &&
        Math.abs(Math.hypot(...instance.rotationQuaternion)-1)<=1e-6 &&
        vector(instance.scale,3) && instance.scale.every(value=>value>0),'Invalid assembly instance.');
      instanceIds.add(instance.id);
    }
    check(assembly.constraints.every(constraint=>record(constraint) && constraint.status==='unverified' &&
      (nonblank(constraint.evidence) || record(constraint.evidence) && Object.keys(constraint.evidence).length > 0)),
      'Unsupported assembly constraint certification.');
  }
  if(manifest.contentRevision!==undefined) {
    const content={schema:manifest.schema,version:manifest.version,assetId:manifest.assetId,name:manifest.name,
      representations:manifest.representations.map(({chunks,...rep})=>rep),assemblies};
    check(validHash(manifest.contentRevision) && await digest(encoder.encode(canonical(content)))===manifest.contentRevision,
      'Content revision integrity check failed.');
  }

  const cache = new Map();
  const inFlight = new Map();
  const cacheLimit = 64 * 1024 * 1024;
  let cachedBytes = 0;
  const usage = {resourceRequests:0, encodedBytes:0, reusedResources:0};
  async function resource(hash) {
    if (cache.has(hash)) {
      const bytes = cache.get(hash);
      cache.delete(hash);
      cache.set(hash, bytes);
      usage.reusedResources++;
      return bytes;
    }
    if (inFlight.has(hash)) {
      usage.reusedResources++;
      return inFlight.get(hash);
    }
    const record = manifest.blobs[hash];
    const operation = (async () => {
      usage.resourceRequests++;
      const received = await readBlob(hash, record.encodedBytes);
      usage.encodedBytes += received.byteLength;
      const bytes = await decodeBlob(record, received, hash);
      if (bytes.byteLength <= cacheLimit) {
        while (cachedBytes + bytes.byteLength > cacheLimit) {
          const oldest = cache.keys().next().value;
          cachedBytes -= cache.get(oldest).byteLength;
          cache.delete(oldest);
        }
        cache.set(hash,bytes);
        cachedBytes += bytes.byteLength;
      }
      return bytes;
    })();
    inFlight.set(hash,operation);
    try { return await operation; }
    finally { inFlight.delete(hash); }
  }
  return {
    manifest: structuredClone(manifest),
    stats: () => ({...usage,cachedBytes}),
    select(request) {
      const profiles={web:'glb',android:'glb',windows:'glb',macos:'glb','ios-ar':'usdz','apple-native':'reality',cutout:'png'};
      check(request && request.state!==undefined, 'An exact state is required.');
      if (request.target!==undefined) check(Object.hasOwn(profiles,request.target) && (request.format===undefined || request.format===profiles[request.target]),'Conflicting or unsupported target profile.');
      const format=request.format ?? profiles[request.target];
      check(typeof format === 'string','Unsupported target or format.');
      const matches=manifest.representations.filter(rep=>canonical(rep.state)===canonical(request.state) &&
        rep.format===format && (request.role===undefined || rep.role===request.role));
      check(matches.length===1,matches.length ? 'Ambiguous representation.' : 'Requested representation is unavailable.');
      return {...structuredClone(matches[0]),status:'research-preview'};
    },
    selectAssembly(id) {
      const assembly=assemblies.find(item=>item.id===id);
      check(assembly,'Requested assembly is unavailable.');
      const result=structuredClone(assembly);
      return {...result,status:'research-preview',instances:result.instances.map(instance=>({...instance,
        representation:{...structuredClone(manifest.representations.find(rep=>rep.id===instance.representationId)),status:'research-preview'}}))};
    },
    async restore(id) {
      const rep = manifest.representations.find(item => item.id === id);
      check(rep, 'Requested representation is unavailable.');
      const bytes = new Uint8Array(rep.rawBytes);
      let offset = 0;
      for (let index = 0; index < rep.chunks.length; index += 8) {
        const parts = await Promise.all(rep.chunks.slice(index,index+8).map(chunk=>resource(chunk.hash)));
        for (const part of parts) {
          bytes.set(part,offset);
          offset += part.byteLength;
        }
      }
      check(offset === rep.rawBytes && await digest(bytes) === rep.sha256, 'Representation integrity check failed.');
      return bytes;
    }
  };
}

// Static HTTP hosting: only package-relative resources are fetched. The reader
// never follows URLs declared by an imported model, and it rejects redirects.
export async function fetchAssetPrototype(directoryUrl) {
  const base = new URL(directoryUrl, globalThis.location?.href);
  check(['http:', 'https:'].includes(base.protocol) && !base.search && !base.hash &&
    !base.username && !base.password && base.pathname.endsWith('/'), 'Expected an HTTP package directory URL.');
  const fetchBytes = async (relative, limit) => {
    const response = await fetch(new URL(relative, base), {credentials: 'omit', redirect: 'error'});
    check(response.ok && response.body, 'Asset resource request failed.');
    return readBounded(response.body, limit);
  };
  return openAssetPrototype(await fetchBytes('manifest.json', MAX_MANIFEST),
    (hash, size) => fetchBytes('blobs/' + hash, size));
}
