// Allow for floating-point rounding at exactly 800 ms (e.g. 2.3 + 0.8 < 3.1).
const maxOffset = 0.8 + 1e-9;

// Prefer the most matches in order, then the smallest total timestamp offset.
// A locally closer repetition may otherwise consume the next word's only match.
function better(a, b) {
  if (a.count !== b.count) return a.count > b.count ? a : b;
  return a.distance <= b.distance ? a : b;
}

export function align(left, right) {
  // Keep the best chain ending at each right word in the 800 ms window.
  // Earlier chains can all extend to the next match, so keep only their best.
  const empty = { count: 0, distance: 0 };
  const ends = Array(right.length).fill(empty);
  let first = 0, earlier = empty;
  for (const [i, word] of left.entries()) {
    if (!word.key) continue;
    while (right[first]?.start < word.start - maxOffset) {
      earlier = better(earlier, ends[first]);
      ends[first++] = empty;
    }
    let prefix = earlier;
    for (let j = first; j < right.length && right[j].start <= word.start + maxOffset; j++) {
      const prior = ends[j];
      if (word.key === right[j].key) {
        const distance = prefix.distance + Math.abs(word.start - right[j].start);
        ends[j] = better(prior, { i, j, count: prefix.count + 1, distance, previous: prefix });
      }
      // Only extend chains from previous rows, so neither word can match twice.
      prefix = better(prefix, prior);
    }
  }
  const pairs = [];
  for (let match = ends.reduce(better, earlier); match.count; match = match.previous) {
    pairs.push({ i: match.i, j: match.j });
  }
  return pairs.reverse();
}
