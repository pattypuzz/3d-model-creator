import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedRepairResponses, selectRepair } from '../lib/editResponseRepair.mjs';

test('paired subset transform matches brute force for every repair and hide combination', () => {
  const k = 6, states = 1 << k, all = states - 1;
  const raw = Uint8Array.from({ length: 257 }, (_, i) => (i * 19 + (i >> 3)) & all);
  const proxy = Uint8Array.from({ length: 257 }, (_, i) => (i * 23 + (i >> 2)) & all);
  const permanent = Uint8Array.from(raw, (_, i) => Number(i % 7 === 0));
  const result = pairedRepairResponses(raw, proxy, k, permanent);
  for (let repair = 0; repair < states; repair++) for (let hidden = 0; hidden < states; hidden++) {
    let brute = 0, revealed = 0, occupied = 0;
    for (let i = 0; i < raw.length; i++) {
      if (permanent[i]) { occupied++; continue; }
      const mixed = (raw[i] & repair) | (proxy[i] & (all ^ repair));
      occupied += Number(Boolean(raw[i] || mixed));
      const visibleRaw = (raw[i] & (all ^ hidden)) === 0;
      const visibleMixed = (mixed & (all ^ hidden)) === 0;
      brute += Number(visibleRaw !== visibleMixed);
      revealed += Number((visibleRaw && raw[i] !== 0) !== (visibleMixed && mixed !== 0));
    }
    assert.equal(result.errors[repair * states + hidden], brute);
    assert.equal(result.revealErrors[repair * states + hidden], revealed);
    assert.equal(result.occupiedByRepair[repair], occupied);
  }
});

test('local gate selects the cheaper one-control repair and catches a hidden overlap loss', () => {
  const raw = Uint8Array.from([3, 1, 2, 3, 3, 1, 2, 3]);
  const proxy = Uint8Array.from([1, 1, 0, 1, 1, 1, 0, 1]);
  const result = selectRepair({ views: [{ width: 4, height: 2, raw, proxy }], controls: 2,
    referenceTriangles: [40, 60], proxyTriangles: [5, 10], globalLimit: 0, localLimit: 0,
    tileSize: 2, minimumOccupied: 1 });
  assert.equal(result.selected.mask, 2);
  assert.equal(result.selected.triangles, 65);
  assert.equal(result.choices[0].feasible, false);
  assert.ok(result.choices[0].witness.global.error > 0);
});

test('empty and malformed sample sets fail closed', () => {
  assert.throws(() => pairedRepairResponses([4], [0], 2));
  assert.throws(() => selectRepair({ views: [{ width: 1, height: 1, raw: [0], proxy: [0] }],
    controls: 1, referenceTriangles: [2], proxyTriangles: [1] }), /no editable foreground/);
});
