// Empirical-Bayes prior and shrinkage for the score tables, split out of scores.mjs.

export const PRIOR_WEIGHT = 5;

// A grade's evidence halves every HALF_LIFE_DAYS, so a model graded months ago
// sinks toward the field instead of holding the top on an old score. A named
// constant, not config: every reader must rank on the same clock.
export const HALF_LIFE_DAYS = 21;
const DAY_MS = 86_400_000;

// Age is clamped at 0: a row stamped ahead of `now` (another machine's clock)
// weighs 1, never more. A row with no parseable `ts` weighs 1 — it cannot be aged.
export function decayWeight(ts, now) {
  const at = Date.parse(ts);
  if (!Number.isFinite(at)) return 1;
  return 0.5 ** (Math.max(0, now - at) / DAY_MS / HALF_LIFE_DAYS);
}

// The later of two `ts` strings, compared as instants; either may be null.
export function laterTs(a, b) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

// Unweighted mean of per-model means, NEVER of all rows: rows pile up where
// routing already sends work, so a row-weighted prior is the busiest model's
// mean and would drag rarely-used models toward it. One model, one vote.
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
