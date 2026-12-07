// The seats block `swarm validate` prints, and the refusal behind it: the graded
// record of every seated model at the moment the seating is decided. It judges
// one thing — a seat over the refusal canon that a launchable model beats on
// both quality and cost, refused unless the task says why. Under canon the
// seating rule gives the seat, so it is not judged. Pure over injected rows.

import { aggregate, frontier, overall } from "./scores.mjs";
import { band, DEFAULT_COST_BANDS } from "./cost.mjs";
import { identityOf, identityKey } from "./contracts.mjs";
import { collapseRoster } from "./discovery.mjs";
import { costView, verdictsIn } from "./cost-view.mjs";
import { successorPitch } from "./supersession.mjs";

// The seating canon: 20 graded runs per model per capability slot. Under it a
// grade is not a verdict — printed as n<20, the rule's own term, which reads as
// the argument FOR the seat.
const CANON_N = 20;

// Twice the canon. At n=20 scores still shrink 20% toward the field's prior, so
// young models are dominated while they are still finding their level; and a
// refused model stops being seated, which freezes its record. A verdict that
// freezes a model has to be firm.
export const REFUSAL_N = 40;

// Why a seat can have no cost, by provider: the meter and the pool are readings
// that can be missing; a rate-card provider is blind only for a model its card omits.
const BLIND_WHY = {
  ollama: "no Ollama usage reading, the weekly allowance is exhausted or was never fetched",
  cursor: {
    none: "no Cursor pool reading yet",
    thin: "too few in-cycle deltas to fit a weight",
  },
};
const blindWhy = (provider, costRows = []) => {
  if (provider === "cursor") {
    const saw = costRows.some((r) => r.provider === "cursor" && r.snapshots > 0);
    return saw ? BLIND_WHY.cursor.thin : BLIND_WHY.cursor.none;
  }
  return BLIND_WHY[provider] ?? "no rate card prices these models";
};

const nPart = (n) => `n=${n}${n < CANON_N ? " n<20" : ""}`;

// Unmeasured never renders as a number: 0.00 reads as terrible when it means
// unknown.
const colPart = (label, cell) =>
  cell && cell.n > 0 ? `${label} ${cell.weighted.toFixed(2)} ${nPart(cell.n)}` : `${label} unmeasured`;

// A seat names its model by the id its provider's catalog lists, and matches
// that id exactly. A shorthand maps to nothing: it reads never graded.

function shown(identity) {
  return identity.explicit && identity.provider ? `${identity.provider}/${identity.model}` : identity.model;
}

function entriesOf(byModel) {
  return [...(byModel || [])].map(([key, entry]) => {
    let parsed = null;
    try {
      const value = JSON.parse(key);
      if (Array.isArray(value) && value.length === 2) parsed = { provider: value[0], model: value[1] };
    } catch { /* legacy model key */ }
    const identity = identityOf(parsed || { ...entry, model: parsed?.model || key });
    return { key, entry, identity };
  });
}

// Returns the store's name for a seated model, or null when nothing matches.
// The caller PRINTS what this resolved to — a silent resolution is a guess the
// reader cannot check.
export function resolveSeatModel(name, byModel) {
  const target = identityOf(name);
  const entry = entriesOf(byModel).find(({ identity }) => identity.model === target.model && (!target.provider || identity.provider === target.provider));
  return entry?.identity.model || null;
}

function resolveSeatIdentity(target, byIdentity) {
  return byIdentity.get(identityKey(target)) || null;
}

// The one frontier the block's "dominated by" and the refusal both read. Every
// row is scored — the prior is the mean of per-model means, so filtering rows
// would move every number in the table — but only a model this machine can
// launch, over canon, may be named as a dominator.
export function seatableFrontier({ seats = [], rows = [], costRows = [], roster = [], bands = DEFAULT_COST_BANDS, now } = {}) {
  const at = now !== undefined ? { now } : {};
  if (!rows.length) return new Map();
  const plain = frontier(rows, costRows, { bands, ...at });
  const byIdentity = new Map(plain.map((e) => [identityKey(identityOf(e)), { identity: identityOf(e), entry: e }]));
  const admitted = new Set();
  const admit = (modelEntry) => {
    const resolved = resolveSeatIdentity(identityOf(modelEntry), byIdentity);
    if (resolved && (resolved.entry.n || 0) >= CANON_N) admitted.add(identityKey(resolved.identity));
  };
  for (const m of roster) admit(m);
  for (const s of seats) admit(s.identity ?? s);
  return new Map(frontier(rows, costRows, { bands, ...at, canDominate: (e) => admitted.has(identityKey(identityOf(e))) })
    .map((e) => [identityKey(identityOf(e)), e]));
}

// A seat whose own record is over the refusal canon and dominated by a model
// the roster can launch, with no reason given. Everything else is left alone:
// a never-graded model, one still inside the fair-shot band, one with no cost
// record (Claude tiers, Codex — no frontier verdict at all).
export function seatRefusals({ seats = [], seatable } = {}) {
  const refusals = [];
  for (const seat of seats) {
    const identity = identityOf(seat.identity ?? seat);
    const entry = seatable.get(identityKey(identity));
    if (!entry || entry.n < REFUSAL_N || !entry.dominatedBy) continue;
    if (typeof seat.seatReason === "string" && seat.seatReason.trim()) continue;
    refusals.push({
      leaf: seat.leaf, model: shown(identity), n: entry.n, wtd: entry.wtd, dominatedBy: entry.dominatedBy,
      ...(seat.digest && { digest: true }),
    });
  }
  return refusals;
}

// Launchable models short of the canon, each with the elder it would replace (the
// family member whose successor it is, read backwards) and that elder's record.
// Sorted best-value elder's successor, frontier elder's, the rest by elder rank, no elder last.
export function gapCandidates({ roster = [], rows = [], costRows = [], bands = DEFAULT_COST_BANDS, valueMargin, cloudSuffix, now } = {}) {
  const at = now !== undefined ? { now } : {};
  if (!roster.length || !rows.length) return [];
  const byIdentity = new Map(frontier(rows, costRows, { bands, ...at })
    .map((e) => [identityKey(identityOf(e)), { identity: identityOf(e), entry: e }]));
  // Store rows join the roster so an elder that has left it is still found.
  const family = collapseRoster([...roster, ...[...byIdentity.values()].map(({ identity }) => identity)]
    .map((m) => {
      const identity = identityOf(m);
      return { ...(identity.provider ? { provider: identity.provider } : {}), model: identity.model };
    }));
  const elderOf = (identity) => family.find((row) => row.supersededBy === identity.model
    && (row.provider || "ollama") === (identity.provider || "ollama"))?.model || null;
  // The rank and verdict words are the table's and the Cost screen's own — the
  // combined-provider ranking and the same costView options the dashboard resolves.
  const rankOf = new Map(overall(rows, { combineProviders: true, ...at }).cells.map((cell, i) => [cell.model, i + 1]));
  const view = costRows.length ? costView(rows, costRows, { bands, valueMargin, cloudSuffix, ...at }) : null;
  const verdictsOf = (provider, model) => verdictsIn(
    view?.sections.find((s) => (s.provider || "unqualified") === (provider || "unqualified")), model);

  const candidates = [];
  for (const modelEntry of roster) {
    const target = identityOf(modelEntry);
    const resolved = resolveSeatIdentity(target, byIdentity);
    const n = resolved?.entry?.n ?? 0;
    if (n >= CANON_N) continue;
    const elder = elderOf(target);
    candidates.push({
      model: target.model,
      // Only a DECLARED provider rides along: writing an inferred one back would
      // flip the identity to explicit and print "ollama/kimi-k2.7-code:cloud".
      ...(target.explicit ? { provider: target.provider } : {}),
      n,
      elder,
      rank: elder ? rankOf.get(elder) ?? null : null,
      verdicts: elder ? verdictsOf(target.provider, elder) : [],
    });
  }
  const tier = (c) => (c.elder == null ? 3 : c.verdicts.includes("best value") ? 0 : c.verdicts.includes("frontier") ? 1 : 2);
  return candidates.sort((a, b) => tier(a) - tier(b)
    || (a.rank ?? Infinity) - (b.rank ?? Infinity)
    || a.n - b.n || a.model.localeCompare(b.model));
}

// The line's own instruction: the reader may have no skill or rule loaded, and
// the seating canon is exactly what a fresh author has not read.
const GAP_INSTRUCTION = "seat it on one bounded leaf this run; a grade at n<20 is not a verdict";

export function seatReport({ models = [], seatable, rows = [], costRows = [], roster = [], bands = DEFAULT_COST_BANDS, valueMargin, cloudSuffix, now } = {}) {
  const at = now !== undefined ? { now } : {};
  if (!models.length || !rows.length) return [];

  // One record per model straight from the source aggregators: frontier's wtd
  // IS overall's combined (it derives from it), plus the cost verdict. Never
  // recompute a copy — the copy is what drifts.
  const frontierRows = frontier(rows, costRows, { bands, ...at });
  const byIdentity = new Map(frontierRows.map((e) => [identityKey(identityOf(e)), { identity: identityOf(e), entry: e }]));
  const implCells = new Map(aggregate(rows, { aspect: "impl", ...at }).aspects[0].cells.map((c) => [identityKey(identityOf(c)), c]));
  const codeCells = new Map(aggregate(rows, { aspect: "code", ...at }).aspects[0].cells.map((c) => [identityKey(identityOf(c)), c]));

  // Cost is known independently of grades: a never-graded model with a history
  // still shows its band, and a graded model without one shows unmeasured.
  const multOf = new Map((costRows || []).map((c) => [identityKey(identityOf(c)), c]));
  const costPart = (identity) => {
    const cost = multOf.get(identityKey(identity));
    const b = cost ? band(cost.mult, bands) : null;
    return b ? `cost ${"$".repeat(b)}` : "cost unmeasured";
  };

  const lines = ["seats:"];
  // When NO seat has a cost, dominance cannot fire for any of them — a per-seat
  // "cost unmeasured" reads as routine, so the block says the seating is blind once, loudly.
  const unpriced = models.map((m) => resolveSeatIdentity(identityOf(m), byIdentity)?.identity || identityOf(m))
    .filter((id) => multOf.get(identityKey(id))?.mult == null);
  if (models.length && unpriced.length === models.length) {
    const why = [...new Set(unpriced.map((id) => id.provider))].map((p) => `${p ?? "unknown provider"}: ${blindWhy(p, costRows)}`);
    lines.push(`  BLIND SEATING: no seated model has a cost, so no seat is checked for dominance. ${why.join("; ")}`);
  }
  const seated = new Set(models.map((m) => identityKey(identityOf(m))));
  for (const modelEntry of models) {
    const target = identityOf(modelEntry);
    const resolved = resolveSeatIdentity(target, byIdentity);
    const resolvedIdentity = resolved?.identity || target;
    const head = `  ${shown(target)} (${(modelEntry.leaves || []).join(", ")})`;
    const entry = resolved?.entry || null;
    const verdict = seatable.get(identityKey(resolvedIdentity)) || null;
    const reason = typeof modelEntry.seatReason === "string" && modelEntry.seatReason.trim() ? modelEntry.seatReason.trim() : null;
    const reasonPart = reason ? [`reason: ${reason}`] : [];
    // No graded row at all: the whole line is the fact, in words — no digits,
    // no dash, nothing that reads as a score.
    if (!entry || entry.wtd == null) {
      lines.push(`${head} · never graded · ${costPart(resolvedIdentity)}${reasonPart.map((p) => ` · ${p}`).join("")}`);
      continue;
    }
    const parts = [
      `overall ${entry.wtd.toFixed(2)} ${nPart(entry.n)}`,
      colPart("impl", implCells.get(identityKey(resolvedIdentity))),
      colPart("code", codeCells.get(identityKey(resolvedIdentity))),
      costPart(resolvedIdentity),
    ];
    if (verdict?.dominatedBy) parts.push(`dominated by ${verdict.dominatedBy}`);
    else if (verdict?.onFrontier) parts.push("seatable frontier");
    if (reason) parts.push(`reason: ${reason}`);
    lines.push(`${head} · ${parts.join(" · ")}`);
  }

  const unseated = (roster || []).filter((m) => !seated.has(identityKey(identityOf(m))));
  // The manifest that already seats a model short of the canon needs no nudge —
  // the seat is taken — so the line only fires when every gap is still open.
  const gaps = gapCandidates({ roster, rows, costRows, bands, valueMargin, cloudSuffix, ...at });
  const gap = gaps.some((c) => seated.has(identityKey(identityOf(c)))) ? null : gaps[0] ?? null;
  if (gap) {
    const state = gap.n > 0 ? nPart(gap.n) : "never graded";
    lines.push(`  gap seat available: ${shown(identityOf(gap))} (${state}) — ${successorPitch(gap)} · ${GAP_INSTRUCTION}`);
  }
  const rest = gap ? unseated.filter((m) => identityKey(identityOf(m)) !== identityKey(identityOf(gap))) : unseated;
  if (rest.length) {
    const items = rest.map((m) => {
      const resolved = resolveSeatIdentity(identityOf(m), byIdentity);
      const entry = resolved?.entry || null;
      return entry && entry.n > 0 ? `${shown(identityOf(m))} ${nPart(entry.n)}` : `${shown(identityOf(m))} never graded`;
    });
    lines.push(`  launchable, not seated: ${items.join(" · ")}`);
  }

  return lines;
}
