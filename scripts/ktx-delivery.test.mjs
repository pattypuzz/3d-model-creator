import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { ktxImageColorSafe, ktxTextureRole } from '../lib/ktxDelivery.mjs';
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
test('Basis encoder only accepts ordinary 8-bit color inputs without embedded profiles',async()=>{
  const image=sharp({create:{width:8,height:8,channels:3,background:'#466b3c'}});
  assert.equal(await ktxImageColorSafe(await image.clone().png().toBuffer(),'image/png','srgb'),true);
  assert.equal(await ktxImageColorSafe(await image.clone().jpeg().toBuffer(),'image/jpeg','srgb'),true);
  assert.equal(await ktxImageColorSafe(await image.clone().withMetadata().jpeg().toBuffer(),'image/jpeg','srgb'),false);
  assert.equal(await ktxImageColorSafe(await image.clone().png({palette:true}).toBuffer(),'image/png','srgb'),false);
});
