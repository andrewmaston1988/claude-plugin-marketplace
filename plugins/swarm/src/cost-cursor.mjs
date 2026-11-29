// Cursor meter maths — split from cost.mjs to hold the 500-line bar; pure over parsed snapshots.

// ---- Cursor meter ────────────────────────────────────────────────────────────
// Same history file, provider-tagged lines. The pool is one account-wide percent,
// so a model's weight is fitted from in-cycle deltas: the pool rise between two
// readings is shared over the models whose tokens rose, in proportion to the
// tokens each added. Weight = pool-% per million tokens.
export const CURSOR_PROVIDER = "cursor";
export const CURSOR_UNIT = "pool-percent/Mtok";
export const MIN_CURSOR_DELTAS = 1;
export const CURSOR_UNIT_LABEL = "pool-% per million tokens, relative to the cheapest measured Cursor model";

// A live reading with a cycle and a percent is a snapshot; anything else (cached,
// stale, unknown) never enters the history — it would difference a guess.
export function cursorSnapshot(reading, now = Date.now()) {
  const pool = reading?.pool;
  if (!pool || pool.provenance !== "live" || !Number.isFinite(pool.percentUsed) || pool.resetAt == null) return null;
  return {
    provider: CURSOR_PROVIDER,
    cycle: String(pool.resetAt),
    totalPercentUsed: pool.percentUsed,
    tokensByModel: { ...reading.tokensByModel },
    nonSeatable: [...(reading.nonSeatable || [])],
    fetchedAt: new Date(now).toISOString(),
  };
}

// Rows per model seen: ptsPerMtok null = unmeasured. Consecutive snapshots in
// different cycles are never differenced, nor are ones where the pool or a
// model's cumulative tokens fell (a reset the cycle key missed). `models` is the
// seatable roster: one the pool has not recorded yet (composer-2.5 until it is
// used) still gets its own unmeasured row, so the roster and the table agree.
export function cursorCostRows(snaps, models = []) {
  // History is append-only, so file order is chronological — no re-sort.
  const cur = snaps.filter((s) => s?.provider === CURSOR_PROVIDER);
  const acc = new Map();
  const slot = (model, nonSeatable) => {
    if (!acc.has(model)) acc.set(model, { model, charge: 0, tokens: 0, deltas: 0, nonSeatable });
    return acc.get(model);
  };
  for (let i = 0; i < cur.length; i++) {
    for (const model of Object.keys(cur[i].tokensByModel || {})) slot(model, (cur[i].nonSeatable || []).includes(model));
    if (i === 0 || cur[i].cycle !== cur[i - 1].cycle) continue;
    const a = cur[i - 1].tokensByModel || {};
    const b = cur[i].tokensByModel || {};
    const dPct = cur[i].totalPercentUsed - cur[i - 1].totalPercentUsed;
    const rises = Object.entries(b).map(([m, t]) => [m, t - (a[m] ?? 0)]);
    if (dPct < 0 || rises.some(([, d]) => d < 0)) continue;
    const moved = rises.filter(([, d]) => d > 0);
    const total = moved.reduce((n, [, d]) => n + d, 0);
    if (dPct <= 0 || !total) continue;
    for (const [m, d] of moved) {
      const s = slot(m, (cur[i].nonSeatable || []).includes(m));
      s.charge += (dPct * d) / total;
      s.tokens += d;
      s.deltas += 1;
    }
  }
  for (const model of models) if (!acc.has(model)) slot(model, false);
  const rows = [...acc.values()].map((s) => ({
    provider: CURSOR_PROVIDER,
    model: s.model,
    unit: CURSOR_UNIT,
    costDomain: `${CURSOR_PROVIDER}:${CURSOR_UNIT}`,
    nonSeatable: s.nonSeatable,
    snapshots: cur.length,
    deltas: s.deltas,
    tokens: s.tokens,
    ptsPerMtok: !s.nonSeatable && s.deltas >= MIN_CURSOR_DELTAS && s.tokens > 0 ? (s.charge / s.tokens) * 1e6 : null,
  }));
  const measured = rows.filter((r) => r.ptsPerMtok != null && r.ptsPerMtok > 0).map((r) => r.ptsPerMtok);
  const floor = measured.length ? Math.min(...measured) : null;
  return rows
    .map((r) => ({ ...r, mult: floor != null && r.ptsPerMtok > 0 ? r.ptsPerMtok / floor : null }))
    .sort((x, y) => (y.mult ?? -1) - (x.mult ?? -1));
}
