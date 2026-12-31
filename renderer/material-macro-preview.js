import * as THREE from 'three';

// The exact maple audit establishes these UV intervals and triangle counts.
function atlasRole(u) {
  if (u >= 0 && u < 491 / 1024) return 'bark';
  if (u >= 493 / 1024 && u <= 1) return 'leaf';
  return null;
}

function alphaReader() {
  const cache = new Map();
  return (material, uv) => {
    const texture = material?.map;
    const image = texture?.source?.data;
    if (!image || !uv) return 0;
    if (!cache.has(image)) {
      const canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      try {
        context.drawImage(image, 0, 0);
        cache.set(image, context.getImageData(0, 0, canvas.width, canvas.height));
      } catch { cache.set(image, null); }
    }
    const data = cache.get(image);
    if (!data) return 0;
    const sample = texture.transformUv(uv.clone());
    const x = THREE.MathUtils.clamp(Math.floor(sample.x * data.width), 0, data.width - 1);
    const y = THREE.MathUtils.clamp(Math.floor(sample.y * data.height), 0, data.height - 1);
    return data.data[4 * (y * data.width + x) + 3] / 255;
  };
}

// Find an actual opaque triangle on each surface of the complete parent model.
// Candidate and parent use the same camera in world space. No geometry is
// extracted, rescaled, cropped, or hidden to manufacture a macro image.
export function mapleMacroFrames(model, bounds, span) {
  const count = { bark: 0, leaf: 0 };
  const candidates = { bark: [], leaf: [] };
  const center = bounds.getCenter(new THREE.Vector3());
  const alpha = alphaReader();
  const barycentric = [[1/3,1/3,1/3],[.5,.25,.25],[.25,.5,.25],[.25,.25,.5]];
  let ambiguous = false;
  model.updateWorldMatrix(true, true);
  model.traverse(mesh => {
    if (!mesh.isMesh) return;
    const { position, uv } = mesh.geometry.attributes;
    const index = mesh.geometry.index;
    const n = index?.count ?? position?.count;
    if (!position || !uv || Array.isArray(mesh.material) || !n || n % 3 || mesh.geometry.groups.length) { ambiguous = true; return; }
    for (let i = 0; i < n; i += 3) {
      const vertices = [0,1,2].map(corner => index ? index.getX(i + corner) : i + corner);
      const coords = vertices.map(v => new THREE.Vector2().fromBufferAttribute(uv, v));
      const role = atlasRole(coords[0].x);
      if (!role || coords.some(coord => atlasRole(coord.x) !== role)) { ambiguous = true; return; }
      count[role]++;
      const points = vertices.map(v => new THREE.Vector3().fromBufferAttribute(position, v).applyMatrix4(mesh.matrixWorld));
      const edge1 = points[1].clone().sub(points[0]);
      const edge2 = points[2].clone().sub(points[0]);
      const normal = edge1.clone().cross(edge2);
      const area = normal.length() / 2;
      if (area < span * span * 1e-8) continue;
      normal.normalize();
      let target, targetUV;
      for (const weights of barycentric) {
        const sampleUV = coords[0].clone().multiplyScalar(weights[0]).addScaledVector(coords[1], weights[1]).addScaledVector(coords[2], weights[2]);
        if (alpha(mesh.material, sampleUV) < .98) continue;
        targetUV = sampleUV;
        target = points[0].clone().multiplyScalar(weights[0]).addScaledVector(points[1], weights[1]).addScaledVector(points[2], weights[2]);
        break;
      }
      if (!target) continue;
      const height = (target.y - bounds.min.y) / Math.max(bounds.max.y - bounds.min.y, 1e-8);
      const radial = new THREE.Vector3(target.x - center.x, 0, target.z - center.z);
      const radius = radial.length() / span;
      // Lower trunk and outer leaf card, prioritizing a nondegenerate surface.
      if (role === 'bark' && (height < .12 || height > .48 || radius > .22)) continue;
      if (role === 'leaf' && (height < .35 || radius < .10)) continue;
      if (normal.dot(radial) < 0) normal.negate();
      const longestEdge = Math.max(edge1.length(), edge2.length(), points[2].distanceTo(points[1]));
      const score = role === 'leaf' ? area * (1 + 6 * radius) : area * (1 - Math.abs(height - .26)) / (.05 + radius);
      candidates[role].push({ target, targetUV, normal, longestEdge, score, mesh, triangle: i / 3 });
    }
  });
  if (ambiguous || count.bark !== 10335 || count.leaf !== 5568) return null;
  const ray = new THREE.Raycaster();
  const frames = {};
  for (const [role, surfaces] of Object.entries(candidates)) {
    surfaces.sort((a,b) => b.score - a.score);
    for (const surface of surfaces.slice(0, 48)) {
      const extent = role === 'bark' ? span * .065 : THREE.MathUtils.clamp(surface.longestEdge * 1.1, span * .035, span * .095);
      const distance = extent / (2 * Math.tan(THREE.MathUtils.degToRad(18)));
      const direction = surface.normal.clone();
      if (Math.abs(direction.y) > .97) direction.add(new THREE.Vector3(.2,0,.1)).normalize();
      const eye = surface.target.clone().addScaledVector(direction, distance);
      ray.set(eye, direction.clone().negate());
      ray.far = distance + span * .002;
      const visible = ray.intersectObject(model, true).find(hit => alpha(hit.object.material, hit.uv) >= Math.max(.5, hit.object.material.alphaTest || 0));
      if (!visible || visible.object !== surface.mesh || visible.faceIndex !== surface.triangle || atlasRole(visible.uv.x) !== role) continue;
      frames[role] = { role, target: surface.target.clone().sub(center), direction: direction.clone(), distance, extent,
        sourceTriangle: surface.triangle, targetUV: surface.targetUV.toArray(), targetAlpha: alpha(surface.mesh.material, surface.targetUV) };
      break;
    }
  }
  return Object.keys(frames).length === 2 ? frames : null;
}

export function macroLightDirection(frame, mode) {
  if (mode === 'front') return frame.direction.clone();
  if (mode === 'back') return frame.direction.clone().negate();
  const tangent = new THREE.Vector3(0,1,0).cross(frame.direction);
  if (tangent.lengthSq() < 1e-5) tangent.set(0,0,1).cross(frame.direction);
  return tangent.normalize().addScaledVector(frame.direction, .24).normalize();
}
