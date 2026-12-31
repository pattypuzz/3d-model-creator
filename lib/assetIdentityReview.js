const { normalizeGrowthReviewIssues } = require('./catalogHub');

const KNOWN_CULTIVAR_ASSETS = {
  'wild-hydrangea:model:1': {
    record:'wild-hydrangea',
    sha256:'2effb24490d6768234e9dd64a7a6f96d789dcaf4ab4148b6e202111d2fa4f06d',
    reason:'The audited model is labeled Annabelle, the seed parent of the distinct cultivar Abetwo. The attached model has no verified Abetwo identity.',
    sourceUrls:['https://patents.google.com/patent/USPP20571P2/en']
  },
  'flowerkisser-after-midnight-english-lavender:model:2': {
    record:'flowerkisser-after-midnight-english-lavender',
    sha256:'e2fe6ef12236abe4d4f671cfba0c5c7746195b6b87c3c78e86c921faf58c40df',
    reason:'The audited model is generic blooming English lavender; its FlowerKisser After Midnight cultivar identity has not been verified.',
    sourceUrls:['https://www.highcountrygardens.com/blogs/perennials/plant-of-the-year-flowerkisser-after-midnight-english-lavender-2019-winner']
  },
  'siberian-iris:model:0': {
    record:'siberian-iris',
    sha256:'25f42918032947fd8c1a847daed6d1fd9a859dede65baab81c591b56c40668e9',
    reason:'The audited generic Siberian iris model has no verified Black Joker cultivar identity or characteristic flower appearance.',
    sourceUrls:['https://www.rhs.org.uk/plants/367366/iris-black-joker-sib/details']
  }
};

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
  const known = Object.hasOwn(KNOWN_CULTIVAR_ASSETS,asset.catalogAssetId) ? KNOWN_CULTIVAR_ASSETS[asset.catalogAssetId] : null;
  const original = asset.versions?.find(version=>version.versionId===asset.originalVersionId)?.sha256;
  if (known && known.record === asset.catalogRecordId && (!original || original === known.sha256) && !issues.some(issue=>issue.assetId===asset.catalogAssetId)) {
    issues.push({status:'asset-identity',field:'assetIndex',assetId:asset.catalogAssetId,reason:known.reason,sourceUrls:known.sourceUrls});
  }
  if (asset.catalogRecordId === 'flowerkisser-after-midnight-english-lavender' && ['after midnight','wwg01','wwg02'].includes(cultivar) && !issues.some(issue=>issue.field==='cultivar')) {
    issues.push({
      status:'asset-identity',field:'cultivar',
      reason:'High Country Gardens names After Midnight WWG01, while Waterwise Gardening lists it as WWG02 and assigns WWG01 to another plant. The registered cultivar code requires reconciliation.',
      sourceUrls:['https://www.highcountrygardens.com/blogs/perennials/plant-of-the-year-flowerkisser-after-midnight-english-lavender-2019-winner','https://www.waterwisegardening.com/plant-breeding']
    });
  }
  return {status:issues.length?'held':'unverified',issues};
}

module.exports = { assetIdentityReview };
