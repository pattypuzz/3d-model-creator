/**
 * Exact paired binary visibility response of all local reference/proxy repair mixtures.
 * A pixel stores the complete set of source and candidate editable blockers in front of
 * a background behind all controls. This measures occupancy, not depth order or shading.
 */
function transform(histogram, bits) {
  for (let bit = 0; bit < bits; bit++) {
    const stride = 1 << bit;
    for (let block = 0; block < histogram.length; block += stride * 2) {
      for (let i = 0; i < stride; i++) histogram[block + stride + i] += histogram[block + i];
    }
  }
  return histogram;
}

/** Return exact XOR sample counts for every repair-mask and hide-mask pair. */
export function pairedRepairResponses(raw, proxy, controls, permanent) {
  if (!Number.isInteger(controls) || controls < 1 || controls > 8 || raw.length !== proxy.length ||
      (permanent && permanent.length !== raw.length)) throw new Error('Invalid paired visibility inputs');
  const states = 1 << controls;
  const all = states - 1;
  const histogram = new Uint32Array(states * states);
  let occupied = 0, permanentCount = 0;
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i], p = proxy[i];
    if (!Number.isInteger(r) || !Number.isInteger(p) || r < 0 || p < 0 || r > all || p > all) throw new Error('Invalid blocker mask');
    // A permanent blocker prevents either editable combination from exposing the sample.
    if (permanent?.[i]) { permanentCount++; continue; }
    if (r || p) occupied++;
    histogram[(r << controls) | p]++;
  }
  transform(histogram, controls * 2);
  const errors = new Uint32Array(states * states);
  const revealErrors = new Uint32Array(states * states);
  const occupiedByRepair = new Uint32Array(states);
  for (let repair = 0; repair < states; repair++) {
    // Raw and mixed both empty iff the raw blockers are empty and proxy blockers are all repaired.
    occupiedByRepair[repair] = raw.length - histogram[repair];
    for (let hidden = 0; hidden < states; hidden++) {
      const reference = histogram[(hidden << controls) | all];
      const mixed = histogram[((hidden | (all ^ repair)) << controls) | (hidden | repair)];
      const common = histogram[(hidden << controls) | (hidden | repair)];
      const index = repair * states + hidden;
      errors[index] = reference + mixed - 2 * common;
      const revealedReference = reference - histogram[all];
      const revealedMixed = mixed - histogram[((all ^ repair) << controls) | repair];
      const revealedCommon = common - histogram[hidden | repair] -
        histogram[((hidden & (all ^ repair)) << controls) | repair] + histogram[repair];
      revealErrors[index] = revealedReference + revealedMixed - 2 * revealedCommon;
    }
  }
  return { errors, revealErrors, occupied, occupiedByRepair, permanentCount, states };
}

/** Evaluate fixed global and tiled constraints, then minimize retained triangle cost. */
export function selectRepair({ views, controls, referenceTriangles, proxyTriangles, globalLimit = 0.035,
  localLimit = 0.15, tileSize = 32, minimumOccupied = 64 }) {
  if (!Array.isArray(views) || !views.length || controls !== referenceTriangles.length ||
      controls !== proxyTriangles.length || ![globalLimit, localLimit].every(x => Number.isFinite(x) && x >= 0 && x <= 1) ||
      !Number.isInteger(tileSize) || tileSize < 1 || !Number.isInteger(minimumOccupied) || minimumOccupied < 1 ||
      ![...referenceTriangles, ...proxyTriangles].every(x => Number.isInteger(x) && x >= 0)) throw new Error('Invalid repair selection');
  if (!Number.isInteger(controls) || controls < 1 || controls > 8) throw new Error('Invalid control count');
  const states = 1 << controls;
  const global = new Float64Array(states);
  const local = new Float64Array(states);
  const restGlobal = new Float64Array(states);
  const restLocal = new Float64Array(states);
  const witness = Array.from({ length: states }, () => ({}));
  for (const [viewIndex, view] of views.entries()) {
    const { width, height, raw, proxy, permanent } = view;
    if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 || width * height !== raw.length) throw new Error('Invalid view dimensions');
    const check = (stats, worst, rest, label, minimum, location) => {
      for (let repair = 0; repair < states; repair++) {
        const occupied = stats.occupiedByRepair[repair];
        if (occupied < minimum) continue;
        for (let hidden = 0; hidden < states; hidden++) {
          const index = repair * states + hidden;
          const exposure = stats.errors[index];
          const revealed = stats.revealErrors[index];
          const error = Math.max(exposure, revealed) / occupied;
          if (hidden === 0) rest[repair] = Math.max(rest[repair], error);
          if (error > worst[repair]) {
            worst[repair] = error;
            witness[repair][label] = { viewIndex, hidden, ...location, error, exposureXor: exposure, revealedXor: revealed, occupied };
          }
        }
      }
    };
    const total = pairedRepairResponses(raw, proxy, controls, permanent);
    if (!total.occupied) throw new Error('View has no editable foreground coverage');
    check(total, global, restGlobal, 'global', 1, {});
    for (let y = 0; y < height; y += tileSize) {
      for (let x = 0; x < width; x += tileSize) {
        const a = [], b = [], blocked = [];
        for (let yy = y; yy < Math.min(height, y + tileSize); yy++) {
          for (let xx = x; xx < Math.min(width, x + tileSize); xx++) {
            const offset = yy * width + xx;
            a.push(raw[offset]); b.push(proxy[offset]); if (permanent) blocked.push(permanent[offset]);
          }
        }
        check(pairedRepairResponses(a, b, controls, permanent ? blocked : undefined), local, restLocal,
          'local', minimumOccupied, { x, y });
      }
    }
  }
  const choices = Array.from({ length: states }, (_, mask) => ({ mask,
    triangles: referenceTriangles.reduce((sum, count, bit) => sum + ((mask & (1 << bit)) ? count : proxyTriangles[bit]), 0),
    globalWorst: global[mask], localWorst: local[mask], witness: witness[mask],
    restGlobalWorst: restGlobal[mask], restLocalWorst: restLocal[mask],
    restFeasible: restGlobal[mask] <= globalLimit && restLocal[mask] <= localLimit,
    feasible: global[mask] <= globalLimit && local[mask] <= localLimit }));
  const selected = choices.filter(row => row.feasible).sort((a, b) => a.triangles - b.triangles ||
    a.globalWorst - b.globalWorst || a.localWorst - b.localWorst || a.mask - b.mask)[0];
  if (!selected) throw new Error('No feasible repair, including the source reference');
  return { selected, choices, controls, views: views.length, globalLimit, localLimit, tileSize, minimumOccupied };
}
