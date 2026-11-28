// Empirical-Bayes prior and shrinkage for the score tables, split out of scores.mjs.

export const PRIOR_WEIGHT = 5;

// The unweighted mean of per-model means — NEVER the mean of all rows.
//
// This is the whole fairness argument. Rows accumulate where routing already
// sends work, so a row-weighted prior IS the most-dispatched model's mean, and
// shrinking a rarely-used model toward it would pull it toward its busiest
// rival — importing exactly the usage bias the store exists to remove. One
// model, one vote.
export function fairPrior(cells) {
  const means = cells.map((c) => c.mean).filter((m) => m != null);
  if (!means.length) return null;
  return means.reduce((a, b) => a + b, 0) / means.length;
}

// Empirical-Bayes shrinkage toward the prior. A thin cell is pulled most; a
// well-evidenced one barely moves. No cell is dropped or penalised for being
// rare — it simply has to earn its position.
export function shrink(mean, n, prior, k = PRIOR_WEIGHT) {
  if (mean == null) return null;
  if (prior == null) return mean;
  return Number(((n * mean + k * prior) / (n + k)).toFixed(2));
}
