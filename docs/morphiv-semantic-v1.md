# Morphiv semantic editing, version 1

The semantic layer is a versioned JSON scene description and ordered edit recipe for the Morphiv research package. It binds typed operations to specific geometry or materials in immutable GLB sources. An AI agent or a human editor can inspect the same document, select a stable ID, and propose a bounded operation without loading binary vertex and texture data. Standard GLB remains the interoperable rendered result.

## Document shape

| Field | Meaning |
| --- | --- |
| `schema`, `version` | Exactly `morphiv-semantic-v1` and `1`. |
| `id` | Stable safe document ID. |
| `name`, `description`, `kind` | Editable human labels and description. `kind` is `plant`, `hardscape`, `scene`, or `other`. |
| `units`, `coordinateSystem` | Exactly `m` (meters) and `gltf-y-up` (glTF right-handed, Y-up coordinates). Rotations use normalized quaternions. |
| `sources` | Immutable inventories of complete, byte-identifiable source GLBs. |
| `operations` | Ordered typed recipe, replayed from the archived sources. |
| `revision` | Lowercase SHA-256 of the canonical UTF-8 JSON document with this field omitted. |

Example of a source and its addressable components and materials, as accepted by `createDocument`:

```json
{
  "id": "garden-1",
  "name": "Garden composition",
  "description": "Owner-labeled tree study",
  "kind": "scene",
  "sources": [
    {
      "id": "tree-1",
      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "name": "Imported tree",
      "provenance": {
        "sourceType": "local-import",
        "identityStatus": "unverified",
        "scientificAgeStatus": "unverified",
        "ownerVisualHold": true
      },
      "components": [
        {"id":"tree-1:root","name":"Imported tree","parentId":null,"nodeIndex":null,"mesh":false},
        {"id":"tree-1:n0","name":"Trunk","parentId":"tree-1:root","nodeIndex":0,"mesh":true},
        {"id":"tree-1:n1","name":"Leaves","parentId":"tree-1:root","nodeIndex":1,"mesh":true}
      ],
      "materials": [
        {"id":"tree-1:m0","index":0,"name":"Bark"}
      ]
    }
  ]
}
```

The example hash is a placeholder. Importers calculate the actual SHA-256 from the original GLB bytes and inventory the corresponding source nodes and materials. Every source contains a synthetic `sourceId:root` component with a null parent and node index. Real components have IDs `sourceId:n<nodeIndex>` keyed by original glTF node index and parent IDs within the same source. The component's `mesh` flag records whether that node directly references a mesh. Materials use `sourceId:m<index>`. Original indices establish stable identity even when two node labels are identical, and node renames never change IDs. The parent hierarchy must reach the synthetic root and cannot contain cycles.

Animated sources also include an optional `animations` array. Each clip has `id` (`sourceId:a<index>`), original `index`, `name`, `durationSeconds`, and `channels`. A channel identifies its `target` component ID, glTF `path` (`translation`, `rotation`, `scale`, or `weights`), `interpolation`, `keyframes`, `startSeconds`, and `endSeconds`. The clip duration is the latest channel timestamp, measured from playback time zero. The materialized animation inventory exposes the current clip names and timing; the source inventory remains the exact original binding. Earlier v1 archives can omit this array and retain their original revisions. An animation edit through the workspace or CLI attaches the verified original inventory in the same atomic revision as the edit.

Provenance is a bounded map of primitive JSON values. Record source attribution, origin, identity or age review states, and explicit holds from an existing trusted source record. Owner descriptions and AI-edited names are labels. A semantic revision validates structure and content integrity. Establishing authorship, botanical identity, scientific age, suitability, or approval requires separate evidence and review.

## Typed operation vocabulary

| `kind` | Target | Required payload and accepted optional fields |
| --- | --- | --- |
| `set-transform` | Component or source root | One or more of `translation` (3 parent-local coordinates, world meters for a source root), `rotation` (normalized quaternion `[x,y,z,w]`), `scale` (3 positive factors). |
| `set-height` | Source root | `meters` (positive target height). |
| `bend` | Mesh-bearing component | `axis` (`x` or `z`), `amount` (signed mesh-local tip displacement). |
| `sculpt` | Mesh-bearing component | `center` (3 mesh-local coordinates), `radius` (positive mesh-local units), `strength` (signed coefficient controlling radial displacement in mesh-local units). |
| `uv-transform` | Mesh-bearing component | `offset` (2 UV coordinates), `scale` (2 nonzero signed factors). |
| `material` | Source material | One or more of `color` (4 linear RGBA values), `roughness`, `metallic` (each 0 through 1). |
| `rename` | Component, source root, material, or animation | `name` (new display label). |
| `set-animation-duration` | Animation clip | `seconds` (positive absolute playback duration, from 0 to the latest keyframe). |
| `remove-source` | Source root | Removes the object from the active scene; original source and prior edits remain recoverable. |
| `group` | Source root IDs | Unique `id`, `name`, `targets` (array of source root IDs). |
| `ungroup` | Active group ID | `id`. |

Except for `group` and `ungroup`, all operations also contain `target` with the exact ID from the source inventory. Groups describe associations between roots. Every root can belong to one active group, and a group ID can only be introduced once in the recipe. Ungrouping removes its association and makes its roots eligible for grouping again. Removing an object also removes its group membership and deactivates its component/material IDs. A removed source remains in the document and archive for provenance and undo. Its previous operations are inactive in the current materialized scene. Removing the last visible object leaves an empty editable project until another object is added.

Example recipe proposals:

```json
[
  {"kind":"set-height","target":"tree-1:root","meters":3.2},
  {"kind":"bend","target":"tree-1:n0","axis":"x","amount":0.15},
  {"kind":"material","target":"tree-1:m0","roughness":0.8},
  {"kind":"rename","target":"tree-1:n0","name":"Main trunk"}
]
```

A transform replaces the specified local translation, rotation, or scale. Height is measured from the source root’s world-space vertex bounds in meters. The height operation scales uniformly and places the bottom at world Y=0. A bend moves vertices along the selected mesh-local X or Z axis, with quadratic displacement from zero at the mesh bottom to `amount` at its top. Sculpt expands or contracts geometry radially from the mesh-local brush center. At distance `d` within the brush radius, let `t = d / radius`. The signed radial displacement is `strength × t × (1 − t)²`, which is zero at the center and edge and peaks at `4/27 × strength` (in magnitude) at one-third of the radius. The preview's `worldAxisScale` gives the world length in meters of each component's transformed local unit axis. Bend and sculpt parameters are local geometry quantities, so the resulting world displacement depends on the component and ancestor transforms, including any nonuniform scale. UV transforms apply to all present texture-coordinate sets. A mesh operation is only addressable on a node that directly owns a mesh. Consumers must evaluate actual rendering compatibility when they materialize the document. The materializer isolates shared mesh data for geometry edits. Geometry deformation rejects animated, skinned, morphed, or non-triangle meshes and sculpt operations that fold or collapse the local geometry. Height editing requires static vertex geometry, and transforms cannot overwrite an animated node’s controlled transform. Unsupported source extensions and alternate scenes are rejected at import. Schema validation establishes the validity of the typed recipe, while the materializer verifies the source hash and inventory against the actual file and determines whether all requested edits can safely be rendered. Exact source bytes remain independently restorable even when a delivery export is modified.

Clip duration editing scales every channel's timestamps proportionally, preserving relative timing, leading delay, target nodes, paths, keyframe values, and interpolation within the Float32 glTF representation. Cubic spline derivatives are adjusted by the ratio of original to retimed segment duration to preserve the curve as defined in the [glTF 2.0 specification, Appendix C.5](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#interpolation-cubic). This accounts for timestamp rounding. The materializer isolates accessors shared with other clips and rejects zero-duration clips, unsupported sampler layouts, or timing and tangent changes outside Float32 precision. When a plan contains animation edits, the complete plan is materialized before publishing; the prior semantic document and source are recoverable by undo or archive restore.

## Programmatic workflow

```js
const {
  createDocument, encodeDocument, decodeDocument, appendOperation,
  addSource, reviseDescription, getGroups
} = require('./lib/morphivSemantic');

let doc = createDocument(input); // The input shape shown above.
const initialRevision = doc.revision;
const archivedJson = encodeDocument(doc); // Canonical UTF-8 Buffer.
const reopened = decodeDocument(archivedJson);

// Read the latest revision immediately before proposing a change.
doc = appendOperation(reopened, {
  kind: 'set-height', target: 'tree-1:root', meters: 3.2
}, initialRevision);
doc = reviseDescription(doc, {description: '3.2-meter tree study'}, doc.revision);
// A second imported source can be added with addSource(doc, source, doc.revision).
const activeGroups = getGroups(doc);
```

`validateDocument(doc)` returns the input after strict checks or throws. `appendOperation`, `addSource`, and `reviseDescription` require the current revision explicitly and return independent documents. Updates preserve existing source inventory, IDs, provenance, and prior operations. The caller is responsible for committing and persisting the returned revision atomically with any required source resources. The source hash must match archived bytes at materialization time. This permits deterministic reconstruction without overwriting the original.

Canonical JSON uses lexicographically sorted object keys, preserves array order, and uses JavaScript JSON primitive serialization. The digest identifies the description and ordered recipe together, including every source hash and its inventory. The format contains no implicit timestamp or random operation data. Stale updates fail at the revision check when applied to the latest document. An intentionally repeated operation with the latest revision becomes another explicit step in the recipe.

## Version 1 bounds

IDs consist of ASCII letters, digits, underscore, period, or hyphen, begin with a letter or digit, and are limited to 128 characters. Reserved object property names are prohibited. Names are nonblank and limited to 512 characters, and descriptions to 16,384 characters. A document allows up to 510 sources, 100,000 components and 100,000 materials across those sources, 10,000 operations, and 32 MiB of canonical JSON. Each provenance map permits up to 32 safe keys, with string values up to 4,096 characters, finite numbers, booleans, and null. Nested provenance objects and unrecognized fields are rejected.

Numeric operations require finite values. Translation and sculpt center components are bounded by ±100,000 local coordinate units. Positive transform scales and heights are restricted to 0.000001–10,000. UV scale magnitudes and offsets are bounded by 10,000, with a minimum scale magnitude of 0.000001. The bend displacement is bounded by ±1,000 mesh-local units. Sculpt radius is 0.000001–1,000 mesh-local units and the strength coefficient is ±1,000 mesh-local units. Quaternion magnitude must be within 0.000001 of one. Animation duration edits accept 0.000001–100,000 seconds. These are storage validation limits. Rendering may impose narrower limits for a specific source.

## Creator and command-line authoring

The **Model Editor** exposes scene objects, physical dimensions, transform controls, local mesh bend/sculpt, UV placement, materials, source groups, undoable object removal, undo/redo and revision-aware AI instructions. Source groups organize related objects. Each member remains independently editable. The editor uses local source GLBs, managed catalog GLBs, and raw prompt-generated candidates when the configured provider is available. Catalog and original source files are read-only.

Open Object details & advanced → AI edit instructions to copy the current document, physical bounds, component/material/animation inventory and operation vocabulary. Paste a JSON object with `expectedRevision` and `operations`. The editor validates the complete plan and materializes the result before publishing any change. Stale or invalid plans leave the previous model and history available. Animation clip rename and duration edits are available through these typed plans and the CLI; the Model Editor viewport continues to show the base pose.

An agent may work with the same protocol outside Electron:

```sh
node scripts/morphiv-agent.mjs create request.json new.morphiv
node scripts/morphiv-agent.mjs inspect new.morphiv
node scripts/morphiv-agent.mjs apply new.morphiv plan.json revised.morphiv
```

A create request has `name`, `description`, `kind`, `sources` (each with `id`, `path`, `name`, optional `provenance`), and optional `operations`. Relative source paths are resolved beside the request file. An edit request has `expectedRevision`, `operations`, and optional `metadata` for name, description or kind. Both require locally available embedded GLBs. The CLI never overwrites an existing archive.

The CLI and Model Editor's copied AI description also expose `sourceDeclarations`, a bounded read-only projection of recognized metadata from the hash-verified source GLBs. Each entry identifies the source and its SHA-256, active state, and unverified declaration status. Botanical labels, age statements, thin-tissue claims, recipe dimensions and named parts are advisory source data. This projection does not alter the semantic revision, authenticate catalog facts, change the measured model bounds, or introduce additional editable component IDs.

The preview's material inventory reports linear RGBA `color`, `roughness`, and `metallic` factors, and `textureChannels` lists the present standard and supported material-extension texture maps. A white base-color factor can accompany a textured, colored surface; the texture is multiplied by the factor at rendering time. The inventory reports map presence and factors, independent of measured texture appearance.

A `.morphiv` archive is a directory containing its content-addressed manifest and blobs. It stores canonical semantic JSON, exact source bytes and an exact materialized master. Opening an archive validates these bindings and independently replays the recipe. A different revision of an existing project imports as a separate project with the same source/part IDs.

New archives declare `master.evidence.materializer`, including identity schema `morphiv-materializer-identity-v1`, engine `morphiv-materializer-v1`, the master GLB generator string, installed materializer and decoder library versions, and Node/V8/Electron/platform/architecture versions. The original generator `glTF-Transform v4.4.0` is fixed under this engine ID to preserve existing GLB bytes. Recipe math, serialization and output-order changes require a new explicit engine ID and frozen replay fixtures. Direct writer/decoder dependencies are pinned and the lockfile records transitive versions. The materializer identity is covered by the archive and content revision digests. Re-saving an earlier archive adds that evidence to the new archive revision while preserving its semantic revision and exact representation bytes.

Creator import and CLI `apply` require exact byte-for-byte master replay, even when the current runtime and declared runtime differ. Earlier archives with no materializer identity remain editable when replay is exact. `morphiv-agent.mjs inspect` can also open a legacy or different-engine archive for read-only inspection after validating the canonical manifest and document, source hashes and inventories, semantic bindings, and exact archived master bytes. Its `compatibility` field explicitly distinguishes `verified-replay` from `read-only`, reports both identities and the archived master hash and size. Read-only results omit materialized bounds, components and other preview data. A replay mismatch under the exact declared runtime is an error. Read-only access never authorizes edits or substitutes archived geometry for recipe replay. Use a compatible Creator or a future explicitly validated migration to resume editing. A materializer identity and digest are content evidence and do not authenticate authorship.

Exports are explicit derivatives. Desktop/web GLB removes the `morphivComponentId` and `morphivMaterialId` editor identity tags while preserving every binary chunk. It intentionally retains the source wrapper's `morphivSourceMetadata` containing the source GLB's asset block, root extras, scene name and scene extras. Review these declarations and any identifying labels or source provenance before sharing a GLB externally. USDZ requires a supported static triangle scene; the export checks geometry and alpha via a Blender USD round trip, applies source-bound native audits and runs `usdchecker --arkit`. These checks do not establish iPhone rendering or optical quality. The PNG output is an editor viewport capture verified for format and transparency; the source revision and capture SHA-256 are recorded. The archive and master retain full detail; optimization work from the separate research pipeline requires its own visual gates.

The editor caps total input bytes and its materialized master at 256 MiB. It rejects unsupported extensions, alternate scenes, unsafe resources, invalid graph topology and oversized data. Geometry editing is local and non-destructive. Existing animations are preserved by compatible GLB imports; editing animated/deformed geometry and static USDZ export of animations are intentionally gated. Physical-device realism and scientific identities/ages require separate evidence.

## Reproducible acceptance checks

Run the semantic, materializer, workspace and CLI tests together:

```sh
node --test scripts/morphiv-semantic.test.cjs scripts/morphiv-model.test.mjs scripts/morphiv-workspace.test.mjs scripts/morphiv-animation-authoring.test.mjs
npm run check
```

The workspace and animation tests default to byte-frozen archives from the prior CLI and signed Electron application. These fixed-hash fixtures cover earlier animation metadata, bend and sculpt replay across runtimes, and the original generator string. See `scripts/fixtures/morphiv-replay/README.md` for provenance and expected digests.

After packaging and signing the exact candidate, run the actual Electron workflow with an isolated profile and the original, real embedded plant GLB:

```sh
node scripts/morphiv-packaged-qa.cjs '/path/to/3D Model Creator.app/Contents/MacOS/3D Model Creator' /path/to/isolated-output /path/to/real-plant.glb /path/to/screenshots
```

The walkthrough must exercise real import, revision and source hashes, actual vertex changes, atomic AI plan acceptance/rejection, archive reopening, layout of all ten navigation buttons at both viewport sizes, unclipped viewport pixels after dimension and transform edits, normal object selection and group movement, source removal and keyboard undo/redo, standard GLB reimport, transparent PNG output, live read-only catalog import, and native AR conversion when its runtime is available. The launched ASAR digest binds the walkthrough to the actual signed candidate. A native verification refusal is recorded separately from a successful conversion. Run the existing full-app regression workflow against the same package. Inspect the actual screenshots, including the original symptom and corrected owner-visible result, before approving either UX or geometry.

For an actual scalar PBR GLB and its exported USDZ, the native test additionally rejects a deliberately changed roughness using the same converted USDZ:

```sh
/path/to/Blender -b --python-exit-code 7 --python scripts/morphiv-native-scalar.test.py -- /path/to/master.glb /path/to/model.usdz
```

This checks actual scalar material bindings; texture and optical fidelity require their respective independent audits and physical-device review. No visual or scientific acceptance follows from a green code-only test.
