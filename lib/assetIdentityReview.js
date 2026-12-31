const { normalizeGrowthReviewIssues } = require('./catalogHub');

// The catalog identity is read-only. A local asset can retain its evidence and
// undergo material or motion QA while its botanical identity is on hold.
function assetIdentityReview(asset) {
  const issues = normalizeGrowthReviewIssues(asset.growthReviewIssues)
    .filter(issue => issue.status === 'asset-identity' && (!issue.assetId || issue.assetId === asset.catalogAssetId));
  const cultivar = String(asset.cultivar || '').trim().toLowerCase();
  const scientificName = String(asset.botanicalName || '').toLowerCase();
  const abigailRoseRecord=asset.catalogRecordId === 'japanese-laceleaf-maple' && cultivar === 'abigail rose';
  if (abigailRoseRecord && scientificName.includes('dissectum')) {
    issues.push({status:'asset-identity',field:'botanicalName',reason:'The catalog names Abigail Rose as dissectum; the RHS classifies Abigail Rose as a dwarf, variegated Acer palmatum. The record and its attached assets need identity reconciliation.',sourceUrls:['https://www.rhs.org.uk/plants/209940/acer-palmatum-abigail-rose-dw-v/details']});
  }
  // All seven currently attached owned models were audited against their source
  // names. A catalog name correction alone cannot establish their cultivar.
  if (abigailRoseRecord && /^japanese-laceleaf-maple:model:[1-7]$/.test(asset.catalogAssetId||'') && !issues.some(issue=>issue.assetId===asset.catalogAssetId)) {
    issues.push({status:'asset-identity',field:'assetIndex',assetId:asset.catalogAssetId,reason:'The audited attached model has no verified Abigail Rose source identity. Correcting the catalog name alone does not establish that this model depicts the cultivar.',sourceUrls:['https://www.rhs.org.uk/plants/209940/acer-palmatum-abigail-rose-dw-v/details']});
  }
  return {status:issues.length?'held':'unverified',issues};
}

module.exports = { assetIdentityReview };
