// First knockout round from pool seeds ('A1','B1',…,'A2',…, rank-major, padded with 'TBD').
// Standard bracket order (seed 1 and 2 meet only in the final), then seeds of the same rank are
// swapped so that pairs from the same group meet as late as the draw allows.
// Later rounds pair winners 1×2, 3×4…, except a 4-game round, which feeds the semis 1×4, 2×3.
const seedSlots = n => { let o = [1]; while (o.length < n) { const m = o.length * 2; o = o.flatMap(s => [s, m + 1 - s]); } return o; };

export function koFirstRound(seeds, catId) {
  const n = seeds.length, slots = seedSlots(n), pos = [];
  slots.forEach((sd, p) => { pos[sd - 1] = p; });
  const grp = s => s === 'TBD' ? '' : s.replace(/\d+$/, '');
  const rank = s => s === 'TBD' ? Infinity : +s.replace(/^\D+/, '');
  // Round in which seeds i and j can first meet: 0 = first round. Earlier meetings cost far more.
  const cost = o => { let c = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++)
      if (grp(o[i]) && grp(o[i]) === grp(o[j])) c += 16 ** (8 - (31 - Math.clz32(pos[i] ^ pos[j])));
    return c; };
  const o = seeds.slice();
  for (let best = cost(o), better = true; better;) {
    better = false;
    // Lowest seeds move first, so the top seeds keep their places when they can.
    for (let i = n - 1; i >= 0; i--) for (let j = i - 1; j >= 0; j--) {
      if (rank(o[i]) !== rank(o[j]) || o[i] === 'TBD') continue;
      [o[i], o[j]] = [o[j], o[i]];
      const c = cost(o);
      if (c < best) { best = c; better = true; } else [o[i], o[j]] = [o[j], o[i]];
    }
  }
  const first = [];
  for (let p = 0; p < n; p += 2) {
    let a = o[slots[p] - 1], b = o[slots[p + 1] - 1];
    if (a === 'TBD') [a, b] = [b, a];
    first.push(b === 'TBD' ? { isBye: true, a, b: '', seedA: a, seedB: '', sa: '', sb: '', catId }
      : { a, b, seedA: a, seedB: b, sa: '', sb: '', catId });
  }
  // The app pairs a 4-game round into the semis crosswise (1×4, 2×3): order the four quarters to match.
  if (first.length < 4) return first;
  const q = first.length / 4, part = k => first.slice(k * q, (k + 1) * q);
  return [...part(0), ...part(2), ...part(3), ...part(1)];
}
