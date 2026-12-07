// `swarm perf` — the ranked overall table by default, with --aspect / --aspects
// for the aspect x model tables. Split out of the CLI entry point so that file
// can carry the in-process sink without growing.
import { getConfig } from "../src/config.mjs";
import { modelRoster } from "../src/roster.mjs";
import { defaultProviderRegistry } from "../src/default-providers.mjs";
import { seatCostRows, costSettings } from "../src/cost-settings.mjs";
import { launchableRoster } from "../src/seat-check.mjs";
import { dim, out } from "../src/ui.mjs";
import { getFlag } from "../src/flags.mjs";
import { identityOf } from "../src/contracts.mjs";

// A row's age, where models read: `wtd` is the decayed score, this is why it sank.
const lastOf = (c) => (c.lastGraded ? String(c.lastGraded).slice(0, 10) : "—");
const hiddenNote = (n) => `    ${n} superseded hidden — swarm perf --all shows them`;

export async function cmdPerf(rest) {
  const { readRows, hideDisabledRows, aggregate, overall, dedupe, scoresPath, frontier, PRIOR_WEIGHT } = await import("../src/scores.mjs");
  const { outcomeTail, infraFooter } = await import("../src/perf-tail.mjs");
  const aspect = getFlag("aspect", rest);
  const model = getFlag("model", rest);
  const domain = getFlag("domain", rest);
  const task = getFlag("task", rest);
  const all = rest.includes("--all");
  const cfg = getConfig();
  const path = scoresPath();
  const registry = defaultProviderRegistry(), rows = hideDisabledRows(readRows(path), cfg, registry, modelRoster({ config: cfg, registry }).models);
  // One clock for every call, so decay weights and hiding agree within a run.
  const now = Date.now();
  const report = aggregate(rows, { aspect, model, domain, task, combineProviders: true, now });
  // Every graded model is priced, launchable or not: a superseded model still has a rate card.
  const roster = await launchableRoster(cfg);
  const costs = await seatCostRows({ cfg, registry, models: [...roster, ...rows.map(identityOf)] });
  const settings = await costSettings(cfg);
  const { bands } = settings;
  // A model is dominated when another is at least as good on both and better
  // on one; `*` marks the frontier. Unmeasured cost renders "—": blank would
  // read as dominated when the truth is unknown.
  const costCols = (f) => ({
    cost: f && f.band != null ? "$".repeat(f.band) : "—",
    frontier: f ? (f.onFrontier ? "*" : f.dominatedBy ? `dom ${f.dominatedBy}` : "—") : "—",
  });
  const byModel = (entries) => {
    const grouped = new Map();
    for (const entry of entries) {
      const list = grouped.get(entry.model) || [];
      list.push(entry);
      grouped.set(entry.model, list);
    }
    return new Map([...grouped].map(([name, list]) => [name, list.length === 1 ? list[0] : { providerLocal: true }]));
  };
  const LEGEND = "    cost $/$$/$$$ = cost multiplier band relative to the base or cheapest measured model within the same provider's cost domain (swarm cost) · * on the quality/cost frontier · dom <model> = a model at least as good and as cheap, better on one, exists · provider-local = multiple providers for this model · — unmeasured, not free · seat from the frontier, never by quality÷cost";
  const filters = Object.entries(report.filters).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(" · ");
  // Lines and rows differ after a re-grade: the store is append-only and the
  // newest row per (resultsDir, leaf) wins, so say both rather than let the raw
  // line count read as coverage.
  const live = dedupe(rows).length;
  const counted = live === rows.length ? `${live} row(s)` : `${live} row(s) (${rows.length} lines, re-grades superseded)`;
  out(`model scores: ${counted} · ${path}`);
  if (filters) out(`filters: ${filters}`);
  out("");
  // The ranked table is the default; `--overall` stays as an alias so existing
  // manifests, skills and habits keep working. Either aspect flag selects a
  // table instead: `--aspect X` one, `--aspects` every aspect.
  const aspectView = rest.includes("--aspects") || aspect !== undefined;
  if (!aspectView) {
    const o = (await import("../src/perf-overall.mjs")).perfOverall({ cfg, roster, rows, costRows: costs, ...settings, model, domain, task, all, now, out });
    const costByModel = byModel(frontier(rows, costs, { model, domain, task, bands, now }));
    const w = Math.max(5, ...o.cells.map((c) => c.model.length));
    out(`    ${"model".padEnd(w)}    n  last graded  overall  ${o.universals.map((a) => a.slice(0, 5).padStart(5)).join("  ")}  cost  frontier`);
    for (const c of o.cells) {
      const cols = o.universals.map((a) => (c.wtds[a] == null ? "—" : c.wtds[a].toFixed(2)).padStart(5)).join("  ");
      const candidate = costByModel.get(c.model);
      const { cost, frontier: fm } = candidate?.providerLocal
        ? { cost: "—", frontier: "provider-local" }
        : costCols(candidate);
      const flag = (c.combined == null ? dim("  [no grades — outcomes only]") : c.provisional ? dim("  [provisional n<5]") : "")
        + (c.supersededBy ? dim(`  [superseded by ${c.supersededBy}]`) : "");
      const tail = outcomeTail(c, report);
      out(`    ${c.model.padEnd(w)}  ${String(c.n).padStart(3)}  ${lastOf(c).padEnd(11)}  ${(c.combined == null ? "—" : c.combined.toFixed(2)).padStart(7)}  ${cols}  ${cost.padEnd(4)}${fm}${flag}${tail ? dim(tail) : ""}`);
    }
    if (o.hidden) out(dim(hiddenNote(o.hidden)));
    out(dim("    overall = mean of the four universal weighted scores; capability aspects excluded"));
    out(dim(LEGEND));
    return 0;
  }
  // A column's n is not the model's n: one `search` row on a model with 25
  // overall reads as a gap seat until the overall n sits beside it.
  const overallCells = overall(rows, { model, domain, task, combineProviders: true, now }).cells;
  const overallN = new Map(overallCells.map((c) => [c.model, c.n]));
  // The same hiding as the ranked table: its held-out set, so an elder hidden
  // there is hidden here — but only by a successor graded on THIS aspect.
  const { heldOut } = await import("../src/perf-overall.mjs");
  const { rankedHiding, supersessionKey } = await import("../src/supersession.mjs");
  const { soleProvider } = await import("../src/cost-view.mjs");
  const held = new Set(heldOut({ cfg, roster, rows, costRows: costs, ...settings, now }).map((g) => g.model).filter((m) => m !== model));
  for (const a of report.aspects) {
    out(`${a.aspect}${a.universal ? dim("  (universal)") : ""}`);
    if (!a.cells.length) {
      // Absence is evidence: an aspect nothing has been graded on is a finding,
      // never a row to hide.
      out(dim("    n=0 — no rows"));
      continue;
    }
    const costByModel = byModel(frontier(rows, costs, { aspect: a.aspect, model, domain, task, bands, now }));
    const { superseded, pending } = rankedHiding(overallCells, { providerOf: soleProvider, cloudSuffix: settings.cloudSuffix, shown: (_p, m) => !held.has(m), aspectCells: a.cells });
    const keyOf = (c) => supersessionKey(soleProvider(c), c.model);
    const shownCells = all ? a.cells : a.cells.filter((c) => !superseded.has(keyOf(c)));
    const w = Math.max(...shownCells.map((c) => c.model.length));
    for (const c of shownCells) {
      const mean = c.mean == null ? "—" : c.mean.toFixed(2);
      const wtd = c.weighted == null ? "—" : c.weighted.toFixed(2);
      const candidate = costByModel.get(c.model);
      const { cost, frontier: fm } = candidate?.providerLocal
        ? { cost: "—", frontier: "provider-local" }
        : costCols(candidate);
      const by = superseded.get(keyOf(c)) ?? pending.get(keyOf(c));
      const flag = (c.n === 0 ? dim("  [no grades — outcomes only]") : c.provisional ? dim("  [provisional n<5]") : "")
        + (by ? dim(`  [superseded by ${by}]`) : "");
      const tail = outcomeTail(c, report, { includeInfra: false });
      const total = overallN.get(c.model);
      const totalPart = Number.isFinite(total) ? `  overall n=${total}` : "";
      out(`    ${c.model.padEnd(w)}  n=${String(c.n).padStart(3)}${totalPart}  last ${lastOf(c)}  mean ${mean.padStart(5)}  wtd ${wtd.padStart(5)}  cost ${cost.padEnd(3)}  ${fm}${flag}${tail ? dim(tail) : ""}`);
    }
    // Both columns show, ranked on wtd: the raw mean is the evidence, the
    // weighted score is what it is worth given how much of it there is.
    const hiddenHere = a.cells.length - shownCells.length;
    if (hiddenHere) out(dim(hiddenNote(hiddenHere)));
    if (a.prior != null) out(dim(`    prior ${a.prior.toFixed(2)} (mean of per-model decayed means; k=${PRIOR_WEIGHT})`));
  }
  for (const line of infraFooter(report, LEGEND)) out(line);
  return 0;
}
