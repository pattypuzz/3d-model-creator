# Offline Metal alpha-overdraw probe

Developer diagnostic for a matched static catalog GLB pair. No app integration or phone instrumentation. Requires macOS with Apple Metal, Xcode CLI tools, Swift and Python 3. Uses only local user-supplied GLBs.

From this folder, with a new output folder:

```sh
python3 prepare.py --baseline /path/baseline.glb --candidate /path/candidate.glb --out /path/new-cases
xcrun swiftc -O Probe.swift -o /path/new-cases/metal-probe
/path/new-cases/metal-probe /path/new-cases
```

The preparer requires a single identity-transformed static mesh, one indexed triangle primitive, an untransformed embedded PNG base-color texture using TEXCOORD_0, and double-sided alpha MASK. It rejects unsupported compression, skin/animation/morph, extensions, texture transform, vertex colors and sampler modes. The proxy uses base-level linear/repeat sampling even where the source specifies mipmapped linear filtering. It creates only a new output folder and leaves input GLBs unchanged.

Both models share a baseline-fitted orthographic camera at 0°, 60°, and 120°. The generated cases include GLB, prepared vertex stream and atlas hashes, cutoff, triangle counts and the number of projected vertices outside the camera viewport (nonzero indicates possible clipping). A native custom Metal pass uses a 512×512 RG16Float additive target. R counts every submitted raster fragment; G counts the fragments whose source alpha survives material cutoff. Both use no depth testing or face culling. Opaque and transparent synthetic overlap calibration must pass exact expected fragment and coverage counts before measuring assets. The probe checks every prepared file hash and expected triangle byte count, and writes results.json only when the output path does not already exist.

The result JSON contains six paired cases, three per asset, and two calibration fixtures. Each case reports projected fragments, alpha surviving/rejected counts, raster and covered pixels, max overlap, per-angle median GPU command time from five warm samples, and all six GPU timing samples. It is a relative projected-alpha raster-work proxy, not an estimate of phone FPS, actual depth-tested overdraw, thermal performance, real AR shading cost, or visual realism. Check silhouette and exact botanical identity independently. Derive any release gate from physical-device profiling.
