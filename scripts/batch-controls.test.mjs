import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { batchControls } from './edit-geometry-bench/batch.mjs';

function fixture({differentTransform=false, transparent=false}={}) {
  const object=new THREE.Group();object.position.set(2,0,1);
  const material=new THREE.MeshStandardMaterial({transparent});const mask=new THREE.MeshBasicMaterial();
  const entries=[];
  for(let control=0;control<3;control++) {
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array([0,0,0,1,0,0,0,1,0]),3));
    geometry.setAttribute('uv',new THREE.BufferAttribute(new Uint16Array([0,0,65535,0,0,65535]),2,true));
    geometry.setIndex(new THREE.BufferAttribute(new Uint16Array([0,1,2]),1));
    const mesh=new THREE.Mesh(geometry,material);if (differentTransform) mesh.position.x=control;
    object.add(mesh);entries.push({mesh,control,layers:mesh.layers.mask,materials:material,originalMaterial:material,mask});
  }
  let disposed=false;return {object,entries,stats:{animationClips:0},dispose(){disposed=true;},isDisposed:()=>disposed};
}

test('compatible controls merge into one draw and preserve exact vertex tuples and index order',()=>{
  const model=fixture();const original=model.entries.map(e=>e.mesh.geometry.index.array.slice());
  batchControls(model);
  assert.equal(model.stats.batchedControls.originalDrawables,3);assert.equal(model.stats.batchedControls.batchedDrawables,1);
  const mesh=model.object.children.at(-1);const g=mesh.geometry;
  assert.deepEqual([...g.index.array],[0,1,2,3,4,5,6,7,8]);
  assert.deepEqual([...g.getAttribute('uv').array],Array(3).fill([0,0,65535,0,0,65535]).flat());
  assert.equal(g.getAttribute('uv').normalized,true);
  model.batchChoose(i=>i===0 || i===2,true);
  assert.equal(g.drawRange.count,6);assert.deepEqual([...g.index.array.slice(0,6)],[0,1,2,6,7,8]);assert.equal(mesh.material,model.entries[0].mask);
  const updates=model.stats.batchedControls.selectionUpdates;
  model.batchChoose(i=>i===0 || i===2,false);assert.equal(model.stats.batchedControls.selectionUpdates,updates);
  model.batchChoose(()=>false,false);assert.equal(g.drawRange.count,0);assert.equal(mesh.layers.mask,0);
  model.batchChoose(()=>true,false);assert.deepEqual([...g.index.array],[0,1,2,3,4,5,6,7,8]);
  assert.deepEqual(model.entries.map(e=>e.mesh.geometry.index.array),original);
  assert.equal(mesh.matrix.elements[12],0);assert.equal(mesh.matrixWorld.elements[12],0);model.object.updateWorldMatrix(true,true);assert.equal(mesh.matrixWorld.elements[12],2);
  model.dispose();assert.equal(model.object.children.length,3);assert.ok(model.isDisposed());
});
test('different transforms and transparent order-sensitive materials remain separate',()=>{
  for(const fixtureOptions of [{differentTransform:true},{transparent:true}]) {
    const model=fixture(fixtureOptions);batchControls(model);assert.equal(model.stats.batchedControls.mergedGroups,0);
    model.batchChoose(i=>i===1,false);assert.deepEqual(model.entries.map(e=>e.mesh.layers.mask),[0,1,0]);model.dispose();
  }
});
test('animated and analytic inputs cannot enter the static batching path',()=>{
  for(const stats of [{animationClips:1},{animationClips:0,analyticCards:{enabled:true}}]) {
    const model=fixture();model.stats=stats;assert.throws(()=>batchControls(model),/non-analytic static/);
  }
});
