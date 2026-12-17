// Model capability scores — append-only JSONL at ~/.swarm/model-scores.jsonl.
//
// One row per graded leaf. Line-atomic appends, so concurrent swarms cannot
// corrupt the store and no run dirties the repo. The aggregator is pure — it
// takes rows, not a path — so it tests without fixtures.

import { appendFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { swarmHome } from "./config.mjs";
import { UNIVERSAL, ASPECTS, OUTCOMES, GRADED_OUTCOMES, INFRA_OUTCOMES } from "./aspects.mjs";
import { band, DEFAULT_COST_BANDS } from "./cost.mjs";
import { identityOf, identityKey, RETIRED_SHORTHANDS } from "./contracts.mjs";
import { isSentinelModel } from "./manifest.mjs";
import { costEntry, costIndex } from "./cost-match.mjs";
import { PRIOR_WEIGHT, fairPrior, shrink, decayWeight, laterTs } from "./scores-prior.mjs";
import { checkDomain, checkTask } from "./grade-fields.mjs";
import { anchorPath, replacementKey } from "./results.mjs";

export { PRIOR_WEIGHT, fairPrior, shrink };

export function scoresPath(env = process.env) {
  return join(swarmHome(env), "model-scores.jsonl");
}

const isInt1to10 = (v) => Number.isInteger(v) && v >= 1 && v <= 10;

// What a `domain` and a `task` are lives in grade-fields.mjs, with the wordings
// and the placeholder rule the skeleton builder quotes too.

function explicitProvider(row) {
  return typeof row?.provider === "string" && row.provider.trim() ? row.provider.trim().toLowerCase() : null;
}

// A bare tier alias ("opus", "sonnet", "haiku") — never a storable model id, and
// the shape backfill-realmodel exists to repair in rows that predate the rule.
export function isAliasModel(model) {
  return typeof model === "string" && RETIRED_SHORTHANDS.has(model.trim().toLowerCase());
}

function displayIdentity(identity) {
  return identity.explicit && identity.provider ? `${identity.provider}/${identity.model}` : identity.model;
}

// Returns an array of human-readable problems; empty means valid. Errors name
// the field and the fix — a bad batch must teach in one round-trip.
export function validateRow(row) {
  const errs = [];
  if (!row || typeof row !== "object" || Array.isArray(row)) return ["row must be a JSON object"];

  if (typeof row.resultsDir !== "string" || !row.resultsDir.trim()) {
    errs.push("resultsDir: required, the run's absolute results directory — it is half the dedupe key, so a row without it cannot be stored");
  }
  if (typeof row.leaf !== "string" || !row.leaf.trim()) {
    errs.push("leaf: required, the task id as it appears in results/<id>.json");
  }
  // A new write always names its provider; rows stored before that rule stay readable.
  const provider = explicitProvider(row);
  if (!provider) {
    errs.push('provider: required, the provider the leaf ran under, e.g. "claude" for "claude-sonnet-5" or "ollama" for a :cloud model');
  }
  if (isAliasModel(row.model)) {
    errs.push(`model: ${JSON.stringify(row.model)} is a Claude alias — grade under the full model id, e.g. "claude-sonnet-5" (the leaf result records it)`);
  } else if (typeof row.model !== "string" || !row.model.trim() || isSentinelModel(row.model)) {
    errs.push(`model: must be a real provider model, not a sentinel (got ${JSON.stringify(row.model)})`);
  }
  errs.push(...checkDomain(row));
  errs.push(...checkTask(row));
  const outcomeOk = OUTCOMES.includes(row.outcome);
  if (!outcomeOk) {
    errs.push(`outcome: must be one of ${OUTCOMES.join(" | ")} (got ${JSON.stringify(row.outcome)})`);
  }
  if (!row.assessedBy || typeof row.assessedBy.session !== "string" || !row.assessedBy.session.trim()) {
    errs.push("assessedBy.session: required — a row must carry who graded it, never read as an operator verdict");
  }

  const graded = GRADED_OUTCOMES.includes(row.outcome);
  const grades = row.grades;
  const values = [];

  // An unrecognised outcome makes every grade rule unanswerable — whether they
  // are required or forbidden depends on it. Report the outcome and stop, so the
  // fix is one line rather than a cascade.
  if (!outcomeOk) return errs;

  if (!graded) {
    // No output, no grades. A leaf whose session died was not bad at adherence —
    // there was no adherence to observe, and the number would average in.
    if (grades !== undefined) {
      errs.push(`grades: must be absent when outcome is ${row.outcome} — you cannot grade a report that was never submitted`);
    }
  } else if (!grades || typeof grades !== "object" || Array.isArray(grades)) {
    errs.push(`grades: required when outcome is ${row.outcome} — output existed, so it is gradeable`);
  } else {
    for (const key of Object.keys(grades)) {
      if (!ASPECTS.includes(key)) {
        errs.push(`grades.${key}: not an aspect — use one of ${ASPECTS.join(" | ")}`);
      }
    }
    for (const key of UNIVERSAL) {
      // Present-but-null is the load-bearing case: an untouched --init skeleton
      // satisfies a presence-only check while shipping every grade empty.
      if (grades[key] == null) {
        errs.push(`grades.${key}: required 1-10 — the four universal aspects are graded on every leaf (got ${JSON.stringify(grades[key])})`);
      }
    }
    for (const key of ASPECTS) {
      const v = grades[key];
      if (v == null) continue; // capability aspects the leaf did not stress
      if (!isInt1to10(v)) {
        errs.push(`grades.${key}: must be an integer 1-10 (got ${JSON.stringify(v)})`);
      } else {
        values.push(v);
      }
    }
  }

  // A bad score without its reason cannot be audited later.
  const hasNote = typeof row.note === "string" && row.note.trim().length > 0;
  if (!hasNote) {
    if (values.some((v) => v <= 4)) errs.push("note: required when any grade is <= 4 — a low score must carry its reason");
    else if (row.outcome !== "completed") errs.push(`note: required when outcome is ${row.outcome}`);
  }

  return errs;
}

// Re-grading a run must REPLACE its rows, not append a second set. Keyed on
// the run's replacement key (resultsDir folded at a recognised Swarm anchor) —
// the engine exposes no run id. A repository-local runs/ row keeps its own
// full-path key, so it never shares a sample with a Swarm-home run of the same
// tail; a pre-move runs/ row and a post-move output/ row for one run share one.
export function dedupeKey(row, { home = swarmHome() } = {}) {
  // JSON-encoded pair, not a joined string: a resultsDir is an absolute path and
  // may contain any separator character you would otherwise pick.
  return JSON.stringify([replacementKey(row.resultsDir, { home }), row.leaf]);
}


// Not validated on read: rows stored before the provider rule stay readable.
export function readRows(path = scoresPath()) {
  if (!existsSync(path)) return [];
  const rows = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // torn tail write from a concurrent append — skip, never abort a query
    }
  }
  return rows;
}

// Banked grades stay on disk; a row whose provider is registered but switched off never reaches
// a surface. A provider-less row is attributed through the roster (the models each provider lists),
// hidden only when every provider listing it is off; a row nothing attributes, or an unregistered one, is kept.
export function hideDisabledRows(rows, config, registry, roster) {
  const off = new Set(registry.list().filter((a) => !a.enabled(config)).map((a) => a.id));
  const listedBy = new Map();
  for (const m of roster) {
    const provider = identityOf(m).provider;
    if (provider) listedBy.set(m.model, [...(listedBy.get(m.model) || []), provider]);
  }
  return rows.filter((r) => {
    const { provider, model } = identityOf(r);
    if (provider) return !off.has(provider);
    const owners = listedBy.get(model);
    return !(owners && owners.every((p) => off.has(p)));
  });
}

// The one key both sides of a graded-ness comparison go through: a store row's
// resultsDir and a runs-tree walk path. Measured in the real store, 349 of 355
// rows use forward slashes while a readdirSync+path.join walk on Windows yields
// backslashes — raw-string membership marks nearly every graded run ungraded,
// silently and permanently. Separators fold to "/", case folds (Windows paths
// are case-insensitive), a trailing separator is stripped.
// Operator decision 2026-09-12: under a runs tree, the key is just <enc>/<name>
// (the two segments after the last "runs" component) — moving SWARM_HOME or the
// machine must not orphan grades. A path with no "runs" component, or fewer than
// two segments after it, keeps the full normalised path.
// Returns null for what cannot identify a run — not a string, empty, or "."
// (a real row in the store): such a key is skipped, never guessed at.
// The fold itself is results.mjs's `anchorPath`: a runs/ anchor folds
// unconditionally (today's behaviour, and the one documented exception that
// keeps a repo-local runs/ row sharing a grading key with a Swarm-home run), and
// an output/ anchor folds only when it is recognised as a Swarm anchor.
export function canonicalRunKey(p, { home = swarmHome() } = {}) {
  if (typeof p !== "string") return null;
  const t = p.trim();
  if (!t || t === ".") return null;
  // anchorPath preserves the path's own case (the replacement key must), but the
  // grading key has always case-folded in full — that is what keeps the 25k stored
  // rows' keys still on a case-insensitive Windows volume, and the documented
  // exception that shares a grading key across case-distinct repository paths.
  const key = anchorPath(t, { home });
  return key == null ? null : key.toLowerCase();
}

// Canonical keys of every resultsDir the store holds ANY row for. A dir is
// graded whatever the outcome — a failed leaf's no-grades row is the correct
// output for a dead leaf — and however many times it was re-graded (re-grading
// appends a superseding row; any of them names the dir). Rows whose resultsDir
// will not canonicalise contribute nothing.
export function gradedRunKeys(rows, { home = swarmHome() } = {}) {
  const keys = new Set();
  for (const row of rows || []) {
    const key = canonicalRunKey(row?.resultsDir, { home });
    if (key != null) keys.add(key);
  }
  return keys;
}

// Validate the WHOLE batch first and reject it entirely on any failure: the
// store is append-only, so a bad row is permanent.
export function appendRows(rows, path = scoresPath()) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("appendRows: no rows to append");
  const problems = [];
  rows.forEach((row, i) => {
    for (const e of validateRow(row)) problems.push(`row ${i} (${row?.leaf ?? "?"}): ${e}`);
  });
  if (problems.length) {
    const err = new Error(`refusing to append ${rows.length} row(s) — ${problems.length} validation problem(s):\n  - ${problems.join("\n  - ")}`);
    err.problems = problems;
    throw err;
  }
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return rows.length;
}

// Newest row per (replacement key, leaf) — later lines win, so a re-grade
// replaces rather than double-weighting the model in every cell it touches.
// `home` reaches the key fold so a pre-move runs/ row and a post-move output/
// row for one run replace each other.
export function dedupe(rows, { home = swarmHome() } = {}) {
  const byKey = new Map();
  for (const row of rows) byKey.set(dedupeKey(row, { home }), row);
  return [...byKey.values()];
}

// Pure: rows in, cells out. Every aspect in the requested set gets an entry
// even with no rows — absence is evidence, and a silently missing row reads as
// coverage that does not exist.
// Grades below which a cell is a coin toss: flagged provisional in every table, and
// the n a successor needs before it takes over an elder's family.
export const PROVISIONAL_N = 5;

export function aggregate(rows, { aspect, model, provider, domain, task, combineProviders = false, now = Date.now(), home = swarmHome() } = {}) {
  if (aspect && !ASPECTS.includes(aspect)) {
    throw new Error(`unknown aspect ${JSON.stringify(aspect)} — use one of ${ASPECTS.join(" | ")}`);
  }
  const wanted = aspect ? [aspect] : ASPECTS;
  // The model filter narrows the output, never the field: the prior is every model's, so a
  // drill-in shows the same shrunk score the full table ranks on.
  const scoped = dedupe(rows, { home }).filter((r) => {
    const identity = identityOf(r);
    return (provider === undefined || identity.provider === String(provider).toLowerCase())
      && (!domain || r.domain === domain)
      && (!task || r.task === task); // a row with no task never matches a --task filter
  });

  // Each row's age weight, once — not once per aspect.
  const weightOf = new Map(scoped.map((r) => [r, decayWeight(r.ts, now)]));
  const keyFor = (identity) => combineProviders
    ? JSON.stringify([identity.model])
    : identityKey(identity);
  // Infra outcomes are tallied PER MODEL, in one pre-pass: counted inside the
  // per-aspect loop they would be multiplied by the aspect count, and put on a
  // cell they would read as the model being bad at adherence.
  const infra = new Map();
  for (const r of scoped) {
    if (!INFRA_OUTCOMES.includes(r.outcome)) continue;
    const identity = identityOf(r);
    const key = keyFor(identity);
    const entry = infra.get(key);
    if (entry) entry.n += 1;
    else {
      infra.set(key, {
        ...(identity.explicit && identity.provider ? { provider: identity.provider } : {}),
        model: identity.model,
        n: 1,
      });
    }
  }

  return {
    aspects: wanted.map((a) => {
      const cells = new Map();
      const cellFor = (identity) => {
        const key = keyFor(identity);
        if (!cells.has(key)) {
          cells.set(key, {
            ...(combineProviders
              ? { providers: [] }
              : identity.explicit && identity.provider ? { provider: identity.provider } : {}),
            model: identity.model,
            n: 0,
            mean: null,
            provisional: true,
            sum: 0,
            wsum: 0,
            wgsum: 0,
            lastGraded: null,
            outcomes: blankOutcomes(),
          });
        }
        const cell = cells.get(key);
        if (combineProviders) {
          if (identity.provider && !cell.providers.includes(identity.provider)) {
            cell.providers.push(identity.provider);
            cell.providers.sort();
          }
        } else if (identity.explicit && identity.provider) {
          cell.provider = identity.provider;
        }
        return cell;
      };
      for (const r of scoped) {
        if (INFRA_OUTCOMES.includes(r.outcome)) continue; // tallied per model, above
        const identity = identityOf(r);
        const grade = r.grades?.[a];
        // An ungraded row declared no aspects — it could not. It still counts
        // under outcomes for every cell of its model, because "an image read
        // kills the session" must be a query result, not a lost afternoon.
        const ungraded = !GRADED_OUTCOMES.includes(r.outcome);
        if (grade == null && !ungraded) continue;
        const cell = cellFor(identity);
        cell.outcomes[r.outcome] += 1;
        if (grade != null) {
          cell.n += 1;
          cell.sum += grade;
          cell.wsum += weightOf.get(r);
          cell.wgsum += weightOf.get(r) * grade;
          cell.lastGraded = laterTs(cell.lastGraded, r.ts ?? null);
        }
      }
      // `n` and `mean` stay raw — what was graded; `weight` and `decayedMean` are
      // that evidence aged, and the shrink runs on them: old evidence is thin evidence.
      const round = (v) => Number(v.toFixed(2));
      const raw = [...cells.values()].map(({ sum, wsum, wgsum, ...c }) => ({
        ...c,
        mean: c.n ? round(sum / c.n) : null,
        weight: round(wsum),
        decayedMean: wsum ? round(wgsum / wsum) : (c.n ? round(sum / c.n) : null),
        provisional: c.n < PROVISIONAL_N,
      }));
      const prior = fairPrior(raw.map((c) => ({ ...c, mean: c.decayedMean })));
      const list = raw.filter((c) => !model || c.model === model)
        .map((c) => ({ ...c, weighted: shrink(c.decayedMean, c.weight, prior) }));
      // Ranked on the shrunk score: an unweighted mean lets one lucky sample head
      // the table two points clear of a forty-sample cell, which the provisional
      // tag warns about but the ordering contradicts.
      list.sort((x, y) => (y.weighted ?? -1) - (x.weighted ?? -1)
        || displayIdentity(identityOf(x)).localeCompare(displayIdentity(identityOf(y))));
      return { aspect: a, universal: UNIVERSAL.includes(a), cells: list, prior };
    }),
    infra: [...infra.values()].sort((x, y) => y.n - x.n || displayIdentity(identityOf(x)).localeCompare(displayIdentity(identityOf(y)))),
    filters: {
      aspect: aspect ?? null,
      model: model ?? null,
      domain: domain ?? null,
      ...(provider !== undefined && { provider: String(provider).toLowerCase() }),
      // Named only when asked for, as `provider` is: the header line the perf
      // command prints comes straight from this object.
      ...(task !== undefined && { task: task ?? null }),
    },
  };
}

function blankOutcomes() {
  return Object.fromEntries(OUTCOMES.map((o) => [o, 0]));
}

// One combined ranking across models: the mean of the four UNIVERSAL weighted
// scores. Capability aspects stay out — they are graded only where a leaf
// stressed them, so averaging them in would punish exactly the models seated
// on hard capability work. Same definition as the seat-economics chart's
// quality axis, but owned here.
export function overall(rows, { model, provider, domain, task, combineProviders = false, now, home = swarmHome() } = {}) {
  const report = aggregate(rows, { model, ...(provider !== undefined && { provider }), domain, task, combineProviders, ...(now !== undefined && { now }), home });
  const universals = report.aspects.filter((a) => a.universal);
  const keyFor = (v) => (combineProviders ? JSON.stringify([identityOf(v).model]) : identityKey(identityOf(v)));
  const infraByKey = new Map(report.infra.map((e) => [keyFor(e), e.n]));
  const byModel = new Map();
  for (const a of universals) {
    for (const c of a.cells) {
      const identity = identityOf(c);
      const key = keyFor(c);
      if (!byModel.has(key)) {
        byModel.set(key, {
          ...(combineProviders ? { providers: [] }
            : identity.explicit && identity.provider ? { provider: identity.provider } : {}),
          model: c.model,
          n: 0,
          combined: null,
          wtds: {},
          provisional: false,
          lastGraded: null,
          outcomes: c.outcomes,
        });
      }
      const cell = byModel.get(key);
      if (combineProviders) {
        for (const p of c.providers || (identity.provider ? [identity.provider] : [])) {
          if (p && !cell.providers.includes(p)) cell.providers.push(p);
        }
        cell.providers.sort();
      } else if (identity.explicit && identity.provider) {
        cell.provider = identity.provider;
      }
      cell.wtds[a.aspect] = c.weighted;
      cell.lastGraded = laterTs(cell.lastGraded, c.lastGraded);
      cell.n = Math.max(cell.n, c.n);
      cell.provisional = cell.provisional || (c.n > 0 && c.provisional);
    }
  }
  // An infra-only model has no graded cell: without this row its whole record shows nowhere.
  const infraOnly = report.infra.filter((e) => !byModel.has(keyFor(e)) && (!model || e.model === model)).map((e) => ({ ...(e.provider ? { provider: e.provider } : {}), model: e.model, n: 0, wtds: {}, lastGraded: null, outcomes: blankOutcomes() }));
  const cells = [...byModel.values(), ...infraOnly].map((c) => {
    const got = universals.map((a) => c.wtds[a.aspect]).filter((v) => v != null);
    return {
      ...c,
      combined: got.length ? Number((got.reduce((x, y) => x + y, 0) / got.length).toFixed(2)) : null,
      // Infra rides the ranked row: it is the model's whole record, and it is
      // deliberately excluded from `combined` above.
      infra: infraByKey.get(keyFor(c)) ?? 0,
    };
  });
  cells.sort((x, y) => (y.combined ?? -1) - (x.combined ?? -1)
    || displayIdentity(identityOf(x)).localeCompare(displayIdentity(identityOf(y))));
  return { cells, universals: universals.map((a) => a.aspect), filters: report.filters };
}

// Pareto dominance: at least as good on score, at least as cheap, strictly
// better on one. Exact equality on both is not dominance.
export const dominates = (a, b) => a.wtd >= b.wtd && a.multiplier <= b.multiplier
  && (a.wtd > b.wtd || a.multiplier < b.multiplier);

// The domination frontier — quality against cost WITHOUT collapsing the two
// into one ratio. A model is dominated iff another participant dominates it
// (see `dominates`); everyone else is on the frontier — including a model
// that only ties on both axes. A ratio fails both directions at once: it lets one cheap
// graded leaf outrank a well-evidenced model, and it silently ranks an
// expensive model low without naming the cheaper model that beat it.
// A model with no multiplier — a Claude tier the history has never priced, or
// a measured-but-thin one — is UNMEASURED: neither on the frontier nor
// dominated, and it dominates nothing. Missing is not 0 (free) and not
// Infinity (dear); absence is not evidence in either direction.
// `canDominate(entry)` limits which participants may dominate, so the seats
// block can name only a model the reader can actually seat.
export function frontier(rows, costs, { aspect, model, provider, domain, task, costDomain, bands = DEFAULT_COST_BANDS, canDominate, now, home = swarmHome() } = {}) {
  const costOf = costIndex(costs);
  const at = now !== undefined ? { now } : {};
  const cells = aspect
    ? aggregate(rows, { aspect, model, ...(provider !== undefined && { provider }), domain, task, ...at, home }).aspects[0].cells
    : overall(rows, { model, ...(provider !== undefined && { provider }), domain, task, ...at, home }).cells;
  // The aggregate's own order is the return order: quality-ranked, never
  // re-ranked by cost — the frontier marks rows, it does not reorder them.
  const entries = cells.map((c) => ({
    ...(c.provider ? { provider: c.provider } : {}),
    model: c.model,
    wtd: aspect ? c.weighted : c.combined,
    n: c.n,
    multiplier: null,
    band: null,
    onFrontier: false,
    dominatedBy: null,
  }));
  const costFor = (entry) => costEntry(costOf, entry, costDomain);
  for (const entry of entries) {
    const cost = costFor(entry);
    if (!cost) continue;
    entry.multiplier = cost.mult ?? null;
    entry.costDomain = cost.costDomain;
    for (const field of ["unit", "source", "classification", "asOf", "value", "baseModel"]) {
      if (cost[field] !== undefined) entry[field] = cost[field];
    }
  }
  const participants = entries.filter((e) => e.wtd != null && e.multiplier != null);
  // `canDominate` narrows who may BEAT a row, never which rows are scored: the
  // prior is the mean of every model's mean, so filtering rows would move every
  // score in the table.
  const dominators = canDominate ? participants.filter(canDominate) : participants;
  for (const e of participants) {
    // The first dominator in aggregate order is the highest-quality one, so a
    // dominated row names the best model that beat it, not just any.
    const dominator = dominators.find((p) => p !== e && p.costDomain === e.costDomain && dominates(p, e));
    if (dominator) e.dominatedBy = displayIdentity(identityOf(dominator));
    else e.onFrontier = true;
  }
  for (const e of participants) e.band = band(e.multiplier, bands);
  return entries;
}
