/** Research-only editable draw batching for compatible, static glTF triangle primitives. */
import * as THREE from 'three';

function rawArray(attribute) {
  if (!attribute.isInterleavedBufferAttribute) return attribute.array;
  const { array, stride } = attribute.data;
  const result = new array.constructor(attribute.count * attribute.itemSize);
  for (let vertex = 0; vertex < attribute.count; vertex++) {
    const start = vertex * stride + attribute.offset;
    result.set(array.subarray(start, start + attribute.itemSize), vertex * attribute.itemSize);
  }
  return result;
}

function attributeSchema(geometry) {
  return Object.entries(geometry.attributes).sort(([a],[b])=>a.localeCompare(b)).map(([name,a])=>{
    const data=a.isInterleavedBufferAttribute ? a.data.array : a.array;
    if (!data || !Number.isInteger(a.itemSize) || a.itemSize < 1 || a.count !== geometry.attributes.position.count) throw new Error('Unsupported batch attribute');
    return [name,a.itemSize,Boolean(a.normalized),data.constructor.name,a.gpuType ?? null];
  });
}

function eligible(entry) {
  const {mesh,materials,mask} = entry;
  const g=mesh.geometry;
  if (mesh.isInstancedMesh || mesh.isSkinnedMesh || Array.isArray(materials) || Array.isArray(mask) ||
      !g.attributes.position || g.groups.length || Object.keys(g.morphAttributes).length ||
      g.getAttribute('_morphiv_card_clip') || materials.transparent || materials.transmission>0 || materials.alphaHash ||
      g.drawRange.start!==0 || g.drawRange.count<(g.index?.count ?? g.attributes.position.count) ||
      (g.index?.count ?? g.attributes.position.count)%3) return false;
  return true;
}

function groupKey(entry, rootInverse) {
  const {mesh,materials,mask,layers}=entry;
  const relative=rootInverse.clone().multiply(mesh.matrixWorld);
  return JSON.stringify([materials.uuid, mask.uuid, layers, mesh.renderOrder, mesh.castShadow, mesh.receiveShadow,
    mesh.frustumCulled, relative.elements, attributeSchema(mesh.geometry)]);
}

function makeGroup(entries, rootInverse) {
  const first=entries[0], schema=attributeSchema(first.mesh.geometry);
  const count=entries.reduce((n,e)=>n+e.mesh.geometry.attributes.position.count,0);
  const totalIndices=entries.reduce((n,e)=>n+(e.mesh.geometry.index?.count ?? e.mesh.geometry.attributes.position.count),0);
  const geometry=new THREE.BufferGeometry();
  for (const [name,size,normalized] of schema) {
    const exemplar=first.mesh.geometry.getAttribute(name);
    const data=rawArray(exemplar);
    const merged=new data.constructor(count*size);
    let offset=0;
    for (const entry of entries) {
      const array=rawArray(entry.mesh.geometry.getAttribute(name));
      merged.set(array,offset); offset+=array.length;
    }
    const attribute=new THREE.BufferAttribute(merged,size,normalized);
    if (exemplar.gpuType!==undefined) attribute.gpuType=exemplar.gpuType;
    geometry.setAttribute(name,attribute);
  }
  const IndexType=count>65535 ? Uint32Array : Uint16Array;
  const all=new IndexType(totalIndices), active=new IndexType(totalIndices);
  const spans=[];
  let vertexOffset=0,indexOffset=0;
  for (const entry of entries) {
    const g=entry.mesh.geometry;
    const vertices=g.attributes.position.count;
    const length=g.index?.count ?? vertices;
    for (let i=0;i<length;i++) {
      const local=g.index ? g.index.getX(i) : i;
      if (!Number.isInteger(local) || local<0 || local>=vertices) throw new Error('Invalid batch source triangle index');
      all[indexOffset+i]=local+vertexOffset;
    }
    spans.push({control:entry.control,start:indexOffset,count:length});
    indexOffset+=length;vertexOffset+=vertices;
  }
  active.set(all);
  const index=new THREE.BufferAttribute(active,1).setUsage(THREE.DynamicDrawUsage);
  geometry.setIndex(index);geometry.setDrawRange(0,totalIndices);
  geometry.computeBoundingBox();geometry.computeBoundingSphere();
  const mesh=new THREE.Mesh(geometry,first.materials);
  mesh.matrix.copy(rootInverse.clone().multiply(first.mesh.matrixWorld));
  mesh.matrixAutoUpdate=false;mesh.layers.mask=first.layers;mesh.renderOrder=first.mesh.renderOrder;
  mesh.castShadow=first.mesh.castShadow;mesh.receiveShadow=first.mesh.receiveShadow;
  mesh.frustumCulled=first.mesh.frustumCulled;
  return {mesh,all,active,index,spans,layer:first.layers,materials:first.materials,mask:first.mask,last:null};
}

/** Does not alter source vertex attributes, material bindings or control grouping. */
export function batchControls(model) {
  if (model.stats.animationClips || model.stats.analyticCards || !model.entries.length) throw new Error('Batching requires non-analytic static control geometry');
  model.object.updateWorldMatrix(true,true);
  const rootInverse=model.object.matrixWorld.clone().invert();
  const groups=[];
  // Only merge adjacent compatible primitives. This avoids reordering unrelated material draws.
  for (const entry of model.entries) {
    if (!eligible(entry)) { groups.push({key:null,entries:[entry]}); continue; }
    const key=groupKey(entry,rootInverse);
    const last=groups.at(-1);
    if (last?.key===key) last.entries.push(entry);
    else groups.push({key,entries:[entry]});
  }
  const batched=[], unbatched=[];
  try {
    for (const group of groups) {
      if (!group.key || group.entries.length<2) {unbatched.push(...group.entries);continue;}
      const result=makeGroup(group.entries,rootInverse);
      batched.push(result);
      for (const e of group.entries) e.mesh.layers.mask=0;
      model.object.add(result.mesh);
    }
  } catch(error) {
    for (const {mesh} of batched) {model.object.remove(mesh);mesh.geometry.dispose();}
    for (const e of model.entries) e.mesh.layers.mask=e.layers;
    throw error;
  }
  const stats={method:'material-transform-compatible static indexed spans',originalDrawables:model.entries.length,
    batchedDrawables:batched.length+unbatched.length,mergedGroups:batched.length,
    extraIndexBytes:batched.reduce((n,g)=>n+g.active.byteLength+g.all.byteLength,0),
    retainedSourceBuffers:true,selectionUpdates:0,indexBytesRewritten:0};
  model.stats.batchedControls=stats;
  model.batchChoose=(predicate,masks)=>{
    for(const e of unbatched) {
      e.mesh.layers.mask=predicate(e.control)?e.layers:0;
      e.mesh.material=masks?e.mask:e.materials;
    }
    for(const group of batched) {
      const state=group.spans.map(s=>Boolean(predicate(s.control)));
      const key=state.map(Number).join('');
      if (key!==group.last) {
        let offset=0;
        for(let i=0;i<group.spans.length;i++) if(state[i]) {
          const s=group.spans[i];group.active.set(group.all.subarray(s.start,s.start+s.count),offset);offset+=s.count;
        }
        group.mesh.geometry.setDrawRange(0,offset);
        group.mesh.layers.mask=offset?group.layer:0;
        if(offset) {group.index.needsUpdate=true;stats.indexBytesRewritten += offset*group.active.BYTES_PER_ELEMENT;}
        stats.selectionUpdates++;group.last=key;
      }
      group.mesh.material=masks?group.mask:group.materials;
    }
  };
  const originalDispose=model.dispose;
  model.dispose=()=>{
    for(const group of batched) {model.object.remove(group.mesh);group.mesh.geometry.dispose();}
    originalDispose();
  };
  return model;
}
