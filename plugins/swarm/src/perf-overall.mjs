// The `swarm perf` ranked table (the default, and the --overall alias), opened by
// the needs-grades block. Lives beside gapCandidates, which decides the block.
import { overall } from "./scores.mjs";
import { DEFAULT_COST_BANDS } from "./cost.mjs";
import { gapCandidates } from "./seats.mjs";
import { rankedHiding, successorPitch, supersessionKey } from "./supersession.mjs";
import { soleProvider } from "./cost-view.mjs";

// The block names every launchable model still short of the canon — read from the
// WHOLE store, never the filtered view, so a filter cannot relabel a well-graded
// model as needing grades. Those models are held out of the ranking beneath.
// `swarm validate` reads the same gap list.
const NEEDS_GRADES = "needs grades — seat one of these on a bounded leaf in your next run — they cannot rank until graded";

export function heldOut({ cfg, roster = [], rows = [], costRows = [], bands = DEFAULT_COST_BANDS, valueMargin, cloudSuffix, now } = {}) {
  return cfg?.grading?.enabled === true
    ? gapCandidates({ roster, rows, costRows, bands, valueMargin, cloudSuffix, now })
    : [];
}

// An elder leaves the table when a later generation is ready AND shown here — a
// held-out successor retires nobody, so its family stays visible and labelled.
// `all` keeps hidden rows; `hidden` counts them. `out` is injected — the module
// decides the lines, the caller owns the destination.
export function perfOverall({ cfg, roster = [], rows = [], costRows = [], bands = DEFAULT_COST_BANDS, valueMargin, cloudSuffix, model, domain, task, all = false, now, out = () => {} } = {}) {
  // One table: models ranked on the mean of the four universal weighted scores;
  // per-aspect columns beside it so the average cannot hide a hole.
  const table = overall(rows, { model, domain, task, combineProviders: true, now });
  const gaps = heldOut({ cfg, roster, rows, costRows, bands, valueMargin, cloudSuffix, now });
  if (gaps.length) {
    out(NEEDS_GRADES);
    for (const g of gaps) out(`    ${g.model}  ${g.elder ? `n=${g.n}  ` : ""}${successorPitch(g)}`);
    out("");
  }
  // An explicit --model names the row the reader asked for; holding it out would print an empty table.
  const held = new Set(gaps.map((g) => g.model).filter((m) => m !== model));
  const { superseded, pending } = rankedHiding(table.cells, { providerOf: soleProvider, cloudSuffix, shown: (_p, m) => !held.has(m) });
  // A roster-only successor has no cell, so only the gap list can name it.
  const gapLabel = new Map(gaps.filter((g) => g.elder).map((g) => [g.elder, g.model]));
  const hidden = new Set();
  for (const cell of table.cells) {
    const key = supersessionKey(soleProvider(cell), cell.model);
    const by = superseded.get(key) ?? pending.get(key) ?? gapLabel.get(cell.model);
    if (by) cell.supersededBy = by;
    if (superseded.has(key) && !held.has(cell.model)) hidden.add(cell.model);
  }
  table.cells = table.cells.filter((c) => !held.has(c.model) && (all || !hidden.has(c.model)));
  table.hidden = all ? 0 : hidden.size;
  return table;
}
