import * as THREE from 'three';

// Rendering only: Morphiv's original parsed hierarchy, material IDs, and
// immutable source bytes remain authoritative for every editing operation.
const unchangedOperations = new Set(['set-transform', 'set-height', 'rename', 'group', 'ungroup', 'remove-source', 'set-animation-duration']);
// Pairwise bounds checks run on moved frames. Leave very large groups on the
// ordinary renderer until a spatial index can guarantee bounded work.
const MAX_BATCH_MEMBERS = 128;
const MAX_COMPARISON_BYTES = 256 * 1024 * 1024;

function sameAttribute(a, b) {
  if (!a || !b || a.count !== b.count || a.itemSize !== b.itemSize || a.normalized !== b.normalized ||
      Boolean(a.isInterleavedBufferAttribute) !== Boolean(b.isInterleavedBufferAttribute)) return false;
  if (a.isInterleavedBufferAttribute && (a.offset !== b.offset || a.data.stride !== b.data.stride)) return false;
  const left = a.isInterleavedBufferAttribute ? a.data.array : a.array;
  const right = b.isInterleavedBufferAttribute ? b.data.array : b.array;
  if (left === right) return true;
  if (!left || !right || left.constructor !== right.constructor || left.byteLength !== right.byteLength) return false;
  const x = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
  const y = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
  return x.every((value, index) => value === y[index]);
}

function sameGeometry(a, b) {
  if (a === b) return true;
  const names = Object.keys(a.attributes);
  return names.length === Object.keys(b.attributes).length && names.every(name => sameAttribute(a.attributes[name], b.attributes[name])) &&
    (a.index === null ? b.index === null : sameAttribute(a.index, b.index)) &&
    a.drawRange.start === b.drawRange.start && a.drawRange.count === b.drawRange.count &&
    JSON.stringify(a.groups) === JSON.stringify(b.groups);
}

function safeMaterial(material) {
  return material && (material.isMeshStandardMaterial || material.isMeshBasicMaterial) && !material.transparent &&
    material.opacity === 1 && !material.alphaHash && !(material.transmission > 0) && !material.clippingPlanes?.length &&
    material.blending === THREE.NormalBlending && material.depthTest && material.depthWrite && material.colorWrite &&
    !material.polygonOffset && !material.stencilWrite && !material.alphaToCoverage &&
    material.onBeforeCompile === THREE.Material.prototype.onBeforeCompile && material.visible;
}

function safeMesh(mesh) {
  return mesh.constructor === THREE.Mesh && mesh.children.length === 0 && mesh.geometry?.isBufferGeometry &&
    !Object.keys(mesh.geometry.morphAttributes).length && !mesh.morphTargetInfluences && !Array.isArray(mesh.material) &&
    safeMaterial(mesh.material) && mesh.onBeforeRender === THREE.Object3D.prototype.onBeforeRender &&
    mesh.onAfterRender === THREE.Object3D.prototype.onAfterRender;
}

function sameRenderState(a, b) {
  return a.layers.mask === b.layers.mask && a.renderOrder === b.renderOrder && a.castShadow === b.castShadow &&
    a.receiveShadow === b.receiveShadow && a.frustumCulled === b.frustumCulled;
}

function visibleInHierarchy(mesh) {
  for (let node = mesh; node; node = node.parent) if (!node.visible) return false;
  return true;
}

function safeMatrix(matrix) {
  const e = matrix.elements;
  if (!e.every(Number.isFinite) || matrix.determinant() <= 0) return false;
  const x = new THREE.Vector3(e[0], e[1], e[2]);
  const y = new THREE.Vector3(e[4], e[5], e[6]);
  const z = new THREE.Vector3(e[8], e[9], e[10]);
  if (Math.min(x.lengthSq(), y.lengthSq(), z.lengthSq()) < 1e-18) return false;
  x.normalize(); y.normalize(); z.normalize();
  // The instanced normal transform assumes orthogonal matrix columns. A
  // rotated child under nonuniform parent scale can introduce shear.
  return Math.max(Math.abs(x.dot(y)), Math.abs(x.dot(z)), Math.abs(y.dot(z))) <= 1e-7;
}

function qualify(model, document, clips) {
  if (!model || !document || clips?.length) return [];
  const sources = new Map(document.sources.map(source => [source.id, source]));
  const components = new Map();
  const materialIndexes = new Map();
  for (const source of sources.values()) {
    for (const component of source.components) components.set(component.id, { source, component });
    materialIndexes.set(source.id, new Map(source.materials.map(material => [material.id, material.index])));
  }
  const comparisons = new WeakMap();
  let remainingComparisonBytes = MAX_COMPARISON_BYTES;
  const equivalentGeometry = (left, right) => {
    if (left === right) return true;
    let cached = comparisons.get(left);
    if (!cached) comparisons.set(left, cached = new WeakMap());
    if (cached.has(right)) return cached.get(right);
    const attributes = [...Object.values(left.attributes), left.index].filter(Boolean);
    const bytes = attributes.reduce((total, attribute) => total + (attribute.isInterleavedBufferAttribute ? attribute.data.array : attribute.array).byteLength, 0);
    if (bytes > remainingComparisonBytes) return false;
    remainingComparisonBytes -= bytes;
    const equal = sameGeometry(left, right);
    cached.set(right, equal);
    return equal;
  };
  // Reimports carry the same source hash but distinct source/component and
  // material IDs. Exclude all occurrences from an edited source, even an edit
  // to a sibling material, so source equivalence remains independently true.
  const edited = new Set();
  for (const operation of document.operations) {
    if (!unchangedOperations.has(operation.kind)) {
      const source = operation.target?.split(':')[0];
      if (!sources.has(source)) return [];
      edited.add(source);
    }
  }
  const ordinals = new Map(), groups = new Map(), eligibleMeshes = [];
  model.traverse(mesh => {
    if (!mesh.isMesh) return;
    let binding;
    for (let node = mesh; node && !binding; node = node.parent) binding = components.get(node.userData.morphivComponentId);
    if (!binding || binding.component.nodeIndex === null) return;
    const { source, component } = binding;
    // Advance ordinals even for excluded primitives, preserving exact GLTF
    // primitive correspondence within a multi-primitive component.
    const ordinal = ordinals.get(component.id) ?? 0;
    ordinals.set(component.id, ordinal + 1);
    if (edited.has(source.id) || source.animations?.length || !safeMesh(mesh)) return;
    eligibleMeshes.push(mesh);
    const materialId = mesh.material.userData.morphivMaterialId;
    const materialIndex = materialIndexes.get(source.id).get(materialId);
    if (materialId && materialIndex === undefined) return;
    const key = JSON.stringify([source.sha256, component.nodeIndex, ordinal, materialIndex ?? null]);
    const group = groups.get(key) ?? [];
    const first = group[0];
    if (first && (!equivalentGeometry(first.geometry, mesh.geometry) || !sameRenderState(first, mesh))) return;
    group.push(mesh);
    groups.set(key, group);
  });
  const repeatedSources = [...groups.values()].filter(group => group.length >= 2);
  const assigned = new Set(repeatedSources.flat());
  // A single imported GLB can itself reference a shared static primitive from
  // multiple nodes. Object identity proves equivalence independently.
  const shared = new Map();
  for (const mesh of eligibleMeshes) {
    if (assigned.has(mesh)) continue;
    const key = `${mesh.geometry.uuid}/${mesh.material.uuid}`;
    const group = shared.get(key) ?? [];
    if (group.length && !sameRenderState(group[0], mesh)) continue;
    group.push(mesh); shared.set(key, group);
  }
  return [...repeatedSources, ...[...shared.values()].filter(group => group.length >= 2)]
    .filter(group => group.length <= MAX_BATCH_MEMBERS);
}

function createBatch(members) {
  const first = members[0];
  const instance = new THREE.InstancedMesh(first.geometry, first.material, members.length);
  instance.layers.mask = first.layers.mask;
  instance.renderOrder = first.renderOrder;
  instance.castShadow = first.castShadow;
  instance.receiveShadow = first.receiveShadow;
  instance.frustumCulled = first.frustumCulled;
  instance.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  instance.visible = false;
  // The original hierarchy remains available for raycasting and semantic IDs.
  instance.raycast = () => {};
  return { members, instance, matrices: null, eligible: false };
}

function updateBatch(batch) {
  const { members, instance } = batch;
  if (!members.every(mesh => visibleInHierarchy(mesh) && safeMesh(mesh) && sameRenderState(members[0], mesh))) return false;
  const matrices = members.map(mesh => mesh.matrixWorld);
  if (batch.matrices && matrices.every((matrix, index) => matrix.equals(batch.matrices[index]))) return batch.eligible;
  batch.matrices = matrices.map(matrix => matrix.clone());
  batch.eligible = false;
  if (!matrices.every(safeMatrix)) return false;
  // Preserve ordinary draw order for intersecting objects and coincident
  // imports. They automatically become eligible when placed separately.
  const boxes = members.map(mesh => {
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    return mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
  });
  for (let i = 0; i < boxes.length; i++) {
    for (let j = 0; j < i; j++) if (boxes[i].intersectsBox(boxes[j])) return false;
  }
  matrices.forEach((matrix, index) => instance.setMatrixAt(index, matrix));
  instance.instanceMatrix.needsUpdate = true;
  instance.computeBoundingBox();
  instance.computeBoundingSphere();
  batch.eligible = true;
  return true;
}

/** A private scene sibling whose instances exist visually only inside a normal
 * viewport draw. Source nodes remain unchanged outside that synchronous draw,
 * including thumbnail, export, hit-test and transform-control operations. */
export function createMorphivPreviewInstancing(scene, model, document, clips = []) {
  const batches = qualify(model, document, clips).map(createBatch);
  const root = new THREE.Group();
  root.name = 'Morphiv preview instancing';
  root.visible = false;
  for (const batch of batches) root.add(batch.instance);
  if (batches.length) scene.add(root);
  return {
    render(renderer, camera) {
      if (!batches.length) { renderer.render(scene, camera); return; }
      model.updateMatrixWorld(true);
      const supportsInstances = !renderer.capabilities || renderer.capabilities.isWebGL2 || renderer.extensions?.has('ANGLE_instanced_arrays');
      if (!supportsInstances) { renderer.render(scene, camera); return; }
      const active = batches.filter(updateBatch);
      try {
        root.visible = active.length > 0;
        for (const batch of active) {
          batch.instance.visible = true;
          for (const mesh of batch.members) mesh.visible = false;
        }
        renderer.render(scene, camera);
      } finally {
        root.visible = false;
        for (const batch of active) {
          batch.instance.visible = false;
          for (const mesh of batch.members) mesh.visible = true;
        }
      }
    },
    dispose() {
      root.removeFromParent();
      // InstancedMesh.dispose releases per-instance buffers only; the original
      // parser-owned geometry and materials are disposed by clearModel.
      for (const batch of batches) batch.instance.dispose();
    },
  };
}
