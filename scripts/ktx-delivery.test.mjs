import test from 'node:test';
import assert from 'node:assert/strict';
import { ktxTextureRole } from '../lib/ktxDelivery.mjs';
test('role-based UASTC selects RGB/linear transfer correctly and keeps mixed/unused maps exact',()=>{
  assert.equal(ktxTextureRole(['baseColorTexture'],'OPAQUE','ktx-color-uastc'),'srgb');
  assert.equal(ktxTextureRole(['baseColorTexture'],'MASK','ktx-color-uastc'),null);
  assert.equal(ktxTextureRole(['baseColorTexture'],'MASK','ktx-mask-uastc'),'srgb');
  assert.equal(ktxTextureRole(['baseColorTexture'],'BLEND','ktx-mask-uastc'),null);
  assert.equal(ktxTextureRole(['normalTexture'],'OPAQUE','ktx-all-uastc'),'linear');
  assert.equal(ktxTextureRole(['occlusionTexture','metallicRoughnessTexture'],'OPAQUE','ktx-all-uastc'),'linear');
  assert.equal(ktxTextureRole(['baseColorTexture','normalTexture'],'OPAQUE','ktx-all-uastc'),null);
  assert.equal(ktxTextureRole(['occlusionTexture'],'OPAQUE','ktx-color-uastc'),null);
  assert.equal(ktxTextureRole([],'OPAQUE','ktx-all-uastc'),null);
});
