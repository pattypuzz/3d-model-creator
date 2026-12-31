# Edit-aware geometry research pilot

Morphiv stores source assets exactly. This separate experimental compiler creates ordinary GLB derivatives while retaining explicit editable control identifiers. The reference partition is audited against the exact imported source. The source and candidate share material textures. Controls derived from geometry are geometric groups and have no certified botanical identity.

A compiler candidate may remove triangles independently in each control. The visual test renders individual alpha-tested masks and computes which sample points become exposed after combinations of hide operations. At each sampled view the comparison uses binary raster coverage and local occupancy, plus actual lit image comparisons of selected edited states. A failure identifies controls to restore from the full reference. A repaired derivative then needs a fresh visual test on held-out camera and lighting configurations. No material transmission, refraction, continuous deformation, scientific age, or novel algorithm certification follows from a binary visibility check.

The CLI workflow uses the existing locked dependencies. The input file declares IDs, source paths and SHA-256 hashes. Files and test outputs live outside the catalog.

```sh
node scripts/edit-geometry-pilot.mjs prepare inputs.json /path/to/new-compile
node scripts/edit-geometry-bench/run.cjs /path/to/new-compile/render-manifest.json /path/to/new-training
node scripts/edit-geometry-pilot.mjs select /path/to/new-compile/compile-receipt.json /path/to/new-training/report.json plan.json
node scripts/edit-geometry-pilot.mjs repair /path/to/new-compile/render-manifest.json plan.json /path/to/new-repair
node scripts/edit-geometry-bench/run.cjs /path/to/new-repair/render-manifest.json /path/to/new-heldout
node scripts/edit-geometry-pilot.mjs archive /path/to/new-repair/render-manifest.json /path/to/new-repair/repair-receipt.json /path/to/new-heldout/report.json /path/to/new-archives
```

Repair decisions identify a tested profile and the source-local control IDs that should retain original geometry. Each decision requires new held-out evidence. Existing aggressive and conservative optimizers provide measured comparison paths. Aggressive flattening may lose edit target identity and is compared only for unedited rendering. Animation or unsupported geometry is conservatively protected; a lack of edit controls is a held case, not a successful edit test. This is a research tool; use independently validated derivatives only where appropriate.

The paired subset transform uses paired per-pixel blocker sets to evaluate every combination of restoring source controls and hiding controls. It chooses the lowest measured triangle-count repair satisfying the predeclared global and tile visibility thresholds. The same source, candidate and sidecar hashes bind the selected result to the training and held-out renders. A source-only repair is an allowed result, and no general optical or performance claim follows.

## Experimental renderer-specific cards

An independent experimental card compiler tests whether two isolated triangles forming a planar affine texture card can be rendered as one oversized triangle. It uses the private `_MORPHIV_CARD_CLIP` interpolated coordinates to discard fragments outside the original card in both the actual color and binary-alpha shaders. Attributes that do not satisfy the strict geometric/affine/normal checks retain their full source triangles. The original standard GLB and all textures remain available.

```sh
node scripts/edit-card-pilot.mjs /path/to/new-compile/render-manifest.json /path/to/cards
node scripts/edit-geometry-bench/run.cjs /path/to/cards/render-manifest.json /path/to/card-renders
```

This is a custom-renderer-only experiment. Standard GLB renderers would show oversized triangles. Do not deliver it to standard viewers or AR conversion. It can reduce submitted triangles while increasing unclipped surface area, fragment work and vertex storage. Actual draw counts and sampled color/visibility must be measured, and no performance gain or supported native device path is implied.
