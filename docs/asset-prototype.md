# Morphiv research prototype (working name)

A directory package containing canonical JSON plus immutable content-addressed resources.
The initial profile archives and reconstructs standards-based source and delivery representations
exactly. It adds independent states, roles, provenance, explicit research holds, and portable
target selection. It is a research prototype, not a certified industry standard.

## Try it

In Creator, generate a Growth Studio set, expand **Technical evidence**, then select **Build
research package**. All available hash-verified GLB, USDZ and preview PNG representations are
written into an isolated local application-data package. Export and approval requirements still
apply; the prototype does not promote a draft asset.

Command line (Node.js 22 or newer):

```sh
node scripts/asset-prototype.cjs pack input.json example.morphiv
node scripts/asset-prototype.cjs inspect example.morphiv
node scripts/asset-prototype.cjs verify example.morphiv
node scripts/asset-prototype.cjs select example.morphiv '{"state":"summer","target":"web"}'
node scripts/asset-prototype.cjs extract example.morphiv summer-web summer.glb --research-preview
```

Example input (paths are relative to the input JSON):

```json
{
  "assetId": "example-original-asset",
  "name": "Original scene",
  "representations": [
    {"id":"summer-web","state":"summer","format":"glb","path":"summer.glb","role":"web-mesh","hold":"research-only"},
    {"id":"summer-apple","state":"summer","format":"usdz","path":"summer.usdz","role":"apple-ar","hold":"research-only"}
  ]
}
```

Explicit dependencies are listed with an original relative URI and a representation ID. Store
the linked source files too. Dependency completeness is not claimed for arbitrary archival formats.
The current exact-state selector supports web, Android, Windows, macOS (GLB), iOS AR (USDZ),
2D cutout (PNG), or a requested explicit source format. A missing state or ambiguous choice fails.

## Browser runtime

Serve the package directory over HTTPS or loopback HTTP. Import the module
`renderer/asset-prototype.mjs` and call `fetchAssetPrototype(directoryUrl)`, then
`select(request)` and `restore(representationId)`. The returned exact bytes can be passed to
a standard renderer. The reader uses Web Crypto for SHA-256 and Compression Streams for gzip.
Brotli is optional when the browser implements the codec. No native renderer or editor claims
support solely because an opaque source format was preserved.

## Integrity and provenance

The revision digest covers canonical manifest metadata and blob index, including encoded bytes.
It is a content-integrity identifier, not a signature of authorship or scientific verification.
The source's identity, review decisions, and elapsed-age uncertainties are separate from exact byte
restoration. Compression is optional and the default gzip profile is intended for broad portability.
A directory is used for HTTP resource reuse and to avoid dependence on platform-specific archive
tools. The source assets remain immutable.

## Benchmark

```sh
node --test scripts/asset-prototype.test.cjs scripts/asset-prototype-web.test.cjs
node scripts/asset-prototype-benchmark.cjs corpus.json NEW_OUTPUT_DIRECTORY --render
```

The benchmark records stored and estimated transfer bytes, exact SHA reconstruction, CPU-side
restore timing, actual fixed-view RGBA parity, and renderer frame timings. It compares the existing
standards-based standalone and shared external glTF baselines under matched compression. Identical
renders establish preservation, not increased realism. Benchmark speed and size measurements
must include metadata, cache state, quality and target device.
