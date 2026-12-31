export function showIdentityReview(element, asset) {
  const held = asset?.identityReview?.status === 'held';
  element.hidden = !held;
  element.textContent = held ? `Botanical identity held. ${asset.identityReview.issues.map(issue => issue.reason).join(' ')} Local material and appearance checks do not certify this cultivar.` : '';
}
