/**
 * version — tiny semver compare for the update-check banner (pure, no deps, unit-testable).
 *
 * We only need a 3-part numeric "is A newer than B" test against GitHub release tags vs the app's own
 * version. Non-numeric/pre-release suffixes are ignored (we compare the leading major.minor.patch).
 */

/**
 * Parse "v1.2.3" / "1.2.3" / "1.2" into [major, minor, patch] numbers (missing parts → 0; a leading
 * `v` and any suffix like "-beta" are stripped). Bad input → [0,0,0].
 * @param {string} v
 * @returns {[number, number, number]}
 */
function parseVersion(v) {
  const s = String(v == null ? '' : v).trim().replace(/^v/i, '');
  const core = s.split(/[-+]/)[0]; // drop pre-release / build metadata
  const parts = core.split('.').map((n) => {
    const x = parseInt(n, 10);
    return Number.isFinite(x) ? x : 0;
  });
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

/**
 * True iff version `a` is strictly greater than version `b` (3-part numeric compare).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isNewer(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return true;
    if (pa[i] < pb[i]) return false;
  }
  return false; // equal
}

module.exports = { parseVersion, isNewer };
