// Preview-only seasonal colors for the calibrated laceleaf maple atlas. A
// published source audit identified 2,784 two-triangle leaf cards right of U=.48.
const SOURCE_SHA = 'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664';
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
  return version?.sha256 === SOURCE_SHA || (version?.recipe === 'pbr-maps' &&
    version.parentSha256 === SOURCE_SHA && version.evidence?.sourceSha256 === SOURCE_SHA &&
    version.evidence?.candidateSha256 === version.sha256 && version.evidence?.originalBaseColorAndGeometryPreserved === true);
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
  for (const entry of staged) {
    entry.foliage = entry.material.clone();
    entry.foliage.name = 'Illustrative seasonal foliage';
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
      reset();
      if (season === 'source' || season === 'summer') return true;
      for (const entry of staged) {
        entry.foliage.color.setRGB(entry.originalColor.r * factor[0], entry.originalColor.g * factor[1], entry.originalColor.b * factor[2]);
        // Keep all vertices, indices, UVs, and original triangle order. Only material groups differ.
        for (const group of entry.groups) entry.geometry.addGroup(group.start, group.count, group.slot);
        entry.mesh.material = [entry.material, entry.foliage];
      }
      return true;
    },
    dispose() {
      reset();
      // The foliage clone shares original texture objects; release only cloned material.
      for (const entry of staged) entry.foliage.dispose();
    },
  };
}
