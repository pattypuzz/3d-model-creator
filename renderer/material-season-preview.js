// Preview-only seasonal colors for the calibrated laceleaf maple atlas. A
// published source audit identified 2,784 two-triangle leaf cards right of U=.48.
const SOURCE_SHA = 'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664';
const SPLIT_SOURCES = new Set([SOURCE_SHA,'d44e031434915d8a41f90164546e40a0c9bf57649169d76df96b13a1d14b0c5d','6372279e7d3f6648d3a77fc5ba5c4575ed04fb0a1a9d875236b04950cc336028']);
const LEAF_TRIANGLES = 2784 * 2;
const FACTORS = {
  source: [1, 1, 1],
  // Spring is deliberately illustrative: a subtle fresh-green bias only.
  spring: [.85, 1, .80],
  summer: [1, 1, 1],
  // Exact peak color multiplier from lib/plant-worker/animation_season.py.
  autumn: [1, .52, .28],
};

export function isSeasonProfileVersion(version) {
  const split = version?.recipe === 'material-split' && version.evidence?.independentMaterials === true &&
    SPLIT_SOURCES.has(version.parentSha256) && version.evidence.sourceSha256 === version.parentSha256 &&
    version.evidence.candidateSha256 === version.sha256 && version.evidence.originalGeometryAndUVsPreserved === true &&
    version.evidence.originalAlphaPreserved === true && (version.evidence.originalMapBindingsPreserved === true ||
      (version.evidence.originalBaseColorBindingPreserved === true && version.evidence.roleOptics?.bark && version.evidence.roleOptics?.leaf));
  return split || SPLIT_SOURCES.has(version?.sha256) || (version?.recipe === 'pbr-maps' &&
    version.parentSha256 === SOURCE_SHA && version.evidence?.sourceSha256 === SOURCE_SHA &&
    version.evidence?.candidateSha256 === version.sha256 && (version.evidence?.originalBaseColorAndGeometryPreserved === true ||
      (version.evidence?.originalGeometryAndUVsPreserved === true && version.evidence?.originalAlphaPreserved === true)));
}

export function prepareMapleSeason(model, version) {
  if (!isSeasonProfileVersion(version)) return null;
  const staged = [];
  const seen = new Set();
  let leafTriangles = 0, woodTriangles = 0, ambiguous = false;
  model.traverse(mesh => {
    if (!mesh.isMesh) return;
    const geometry = mesh.geometry, uv = geometry?.attributes?.uv, index = geometry?.index;
    const material = mesh.material;
    if (!uv || !material?.map || !material.color || Array.isArray(material) || geometry.groups.length || seen.has(geometry)) {
      ambiguous = true; return;
    }
    seen.add(geometry);
    const count = index?.count ?? uv.count;
    if (count % 3 || geometry.drawRange.start !== 0 || geometry.drawRange.count < count) { ambiguous = true; return; }
    const groups = [];
    let previous = -1;
    for (let offset = 0; offset < count; offset += 3) {
      const a = uv.getX(index ? index.getX(offset) : offset);
      const b = uv.getX(index ? index.getX(offset + 1) : offset + 1);
      const c = uv.getX(index ? index.getX(offset + 2) : offset + 2);
      if (![a, b, c].every(Number.isFinite)) { ambiguous = true; return; }
      const leaf = Math.min(a, b, c) > .48;
      // Require the atlas boundary to separate the complete triangles.
      if (!leaf && Math.max(a, b, c) > .48) { ambiguous = true; return; }
      if (leaf) leafTriangles++; else woodTriangles++;
      const slot = leaf ? 1 : 0;
      if (previous === slot) groups.at(-1).count += 3;
      else groups.push({ start: offset, count: 3, slot });
      previous = slot;
    }
    if (groups.some(group => group.slot === 1)) staged.push({ mesh, geometry, groups, material });
  });
  // Refuse any unexpected atlas or geometric arrangement. No source data is edited.
  if (ambiguous || leafTriangles !== LEAF_TRIANGLES || woodTriangles === 0) return null;
  const backlight = { value: 0 };
  let currentSeason = 'source';
  for (const entry of staged) {
    if (!entry.material.isMeshStandardMaterial) return null;
  }
  for (const entry of staged) {
    entry.foliage = entry.material.clone();
    entry.foliage.name = 'Illustrative seasonal foliage';
    // Preview-only diffuse backlighting, confined to the verified leaf triangles.
    // Preserve alpha masking, original UVs, and bark material.
    entry.foliage.customProgramCacheKey = () => 'maple-leaf-backlight-v3';
    entry.foliage.onBeforeCompile = shader => {
      shader.uniforms.leafBacklight = backlight;
      shader.fragmentShader = 'uniform float leafBacklight;\n' + shader.fragmentShader.replace(
        '#include <lights_fragment_end>', `#include <lights_fragment_end>
        #if NUM_DIR_LIGHTS > 0
          // A thin scattering sheet responds to illumination on the side
          // opposite the visible face. Use the underlying surface normal so
          // tiny normal-map slopes do not produce alternating opaque patches.
          float leafIncidence = max(-dot(nonPerturbedNormal, directionalLights[0].direction), 0.0);
          // Illustrative RGB weighting of the 650/550/450 nm transmission shape
          // from an Acer palmatum specimen (Morimoto et al., 2022, Zenodo 5217752).
          // These are spectral samples, not calibrated RGB/mapped cultivar data.
          vec3 leafTransmission = vec3(0.06755, 0.17333, 0.02365);
          float leafTexture = mix(0.45, 1.0, sqrt(clamp(dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0)));
          reflectedLight.directDiffuse += leafTransmission * directionalLights[0].color * leafBacklight * leafIncidence * leafTexture * RECIPROCAL_PI;
        #endif`);
    };
    entry.originalColor = entry.material.color.clone();
  }
  function reset() {
    for (const entry of staged) {
      entry.geometry.clearGroups();
      entry.mesh.material = entry.material;
    }
  }
  return {
    leafTriangles,
    apply(season) {
      const factor = FACTORS[season];
      if (!factor) return false;
      currentSeason = season;
      reset();
      if ((season === 'source' || season === 'summer') && !backlight.value) return true;
      for (const entry of staged) {
        entry.foliage.color.setRGB(entry.originalColor.r * factor[0], entry.originalColor.g * factor[1], entry.originalColor.b * factor[2]);
        // Keep all vertices, indices, UVs, and original triangle order. Only material groups differ.
        for (const group of entry.groups) entry.geometry.addGroup(group.start, group.count, group.slot);
        entry.mesh.material = [entry.material, entry.foliage];
      }
      return true;
    },
    setBacklight(enabled) {
      backlight.value = enabled ? 1.0 : 0;
      this.apply(currentSeason);
    },
    dispose() {
      reset();
      // The foliage clone shares original texture objects; release only cloned material.
      for (const entry of staged) entry.foliage.dispose();
    },
  };
}
