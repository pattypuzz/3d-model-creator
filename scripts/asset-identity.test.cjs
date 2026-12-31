const assert = require('node:assert/strict');
const test = require('node:test');
const { assetIdentityReview } = require('../lib/assetIdentityReview');

test('record-level cultivar conflict applies even without an older asset-specific annotation', () => {
  const review=assetIdentityReview({catalogRecordId:'japanese-laceleaf-maple',catalogAssetId:'japanese-laceleaf-maple:model:5',botanicalName:'Acer palmatum dissectum',cultivar:'Abigail Rose'});
  assert.equal(review.status,'held');
  assert.match(review.issues[0].reason,/RHS classifies Abigail Rose/);
  assert.ok(review.issues[0].sourceUrls[0].startsWith('https://www.rhs.org.uk/'));
  const renamed=assetIdentityReview({catalogRecordId:'japanese-laceleaf-maple',catalogAssetId:'japanese-laceleaf-maple:model:7',botanicalName:'Acer palmatum',cultivar:'Abigail Rose'});
  assert.equal(renamed.status,'held');
  assert.match(renamed.issues[0].reason,/name alone/);
  assert.equal(assetIdentityReview({catalogRecordId:'japanese-laceleaf-maple',catalogAssetId:'new-verified-source',botanicalName:'Acer palmatum',cultivar:'Abigail Rose'}).status,'unverified');
});

test('asset-specific identity issues do not transfer to an unrelated asset or imply confirmation', () => {
  const issue={status:'asset-identity',field:'model',reason:'Wrong cultivar',assetId:'record:model:1',sourceUrls:[]};
  assert.equal(assetIdentityReview({catalogAssetId:'record:model:1',growthReviewIssues:[issue]}).status,'held');
  assert.deepEqual(assetIdentityReview({catalogAssetId:'record:model:2',growthReviewIssues:[issue]}),{status:'unverified',issues:[]});
  assert.deepEqual(assetIdentityReview({identityReview:{status:'verified'}}),{status:'unverified',issues:[]});
});
