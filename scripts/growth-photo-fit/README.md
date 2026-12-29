# Photo-guided crown fit (experimental developer proposal)

Offline local MLX + Blender source geometry experiment. It produces a standalone review proposal and never changes catalog models, approved growth sets, or product settings. The only allowlisted input is the **exact previously tested normalized eastern-red-maple:model:1 GLB** and its existing matched source render. The hash of the source model is `6f443cf6088c278256f117dcd87ab27b55164f27d5fcf90df10f3ae1da5316bb`. The generic source file name does not certify the Brandywine cultivar. No supported chronological age is inferred.

Run with an explicit local Python 3.13 environment containing MLX 0.32.5, Pillow and NumPy; no dependency install is attempted by this tool. The proposal directory must not exist. The profile JSON must contain ten top-to-bottom source and photo rows with fields `yNormalized` and `meanWidthPerHeight`, measured from the supplied source render and reference mask. This is the profile structure of the existing Apple Vision benchmark; the CLI independently checks the input width profile against the actual supplied images, allowing minor raster-band rounding differences. Pass the expected reference mask SHA-256 obtained from its provenance.

```sh
MLX_PYTHON=/full/path/to/isolated-mlx-python
BLENDER=/Applications/Blender.app/Contents/MacOS/Blender
OUT=/full/path/to/new-proposal
"$MLX_PYTHON" fit.py --source-glb /path/mature.glb \
  --source-render /path/mature.png --profile /path/maple-mask-profile.json \
  --reference-mask /path/mask.png --reference-sha256 EXPECTED_SHA256 --out "$OUT"
"$BLENDER" -b -t 3 --python deform.py -- "$OUT"
usdchecker --arkit "$OUT/fitted.usdz" > "$OUT/fitted.usdchecker.log"
"$MLX_PYTHON" measure.py "$OUT"
```

The MLX stage uses 301 gradient/Adam steps to fit a bounded, smooth radial envelope to the measured photo foreground width profile. The lower trunk stays pinned. Blender applies the same tested height-dependent radial fit to source woody-component proxies and translates each foliage component rigidly using its inferred nearest woody surface. It preserves triangles, rooted height, source UVs and textures, and checks within-component edge-distance changes before export. Original inputs are copied into the standalone proposal and verified by hash. Existing deformation outputs and the measured profile report cannot be overwritten. The result includes the fitted GLB, USDZ, two matched angles, artifact hashes, and independent realized silhouette profile measurements.

Measured benchmark (Apple M1 Max, MLX GPU): 301 steps in 0.270s; silhouette-surrogate MAE .19195 to .01951; actual render width/height .511 to .813 against .787 reference; actual rendered width profile MAE .19128 to .04717. Same 28,444 triangles and 8.382 m height, experimental max spread 4.115 to 6.216 m. The average inside-span alpha fill fell .6235 to .5293, clearly exposing the current source's foliage-density limitation. Actual USDZ passed native ARKit file validation, with no physical phone performance or visual-USDZ proof. Treat results as review-only and do not interpret the fitted silhouette or mask as verified botanical age, accurate hidden structure, or true leaf density.

A future backend can invoke the explicit fit interpreter and the current Blender worker executable using argument arrays, retain the output as a standalone local proposal, and expose realized-profile receipts for approve/reject review. Do not route it into the normal growth set or accept other input assets until a separate allowlist and proof exists.
