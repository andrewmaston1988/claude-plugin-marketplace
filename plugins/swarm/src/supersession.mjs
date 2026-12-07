// Which rows a lineage collapse hides: the supersession reading, the elders
// still waiting on a graded successor, and the tables that drop them.
import { collapseFamilies, visibleModels } from "./discovery.mjs";
import { PROVISIONAL_N } from "./scores.mjs";

// The key a supersession reading is looked up by. Provider-qualified at this one
// site: two providers that share a model name must never chain into each other's
// family, and every caller of the map below has to agree on the tuple shape.
export const supersessionKey = (provider, model) => JSON.stringify([provider, model]);

// Which rows a collapse hides, as provider+model -> the model that supersedes it,
// beside the elders it would have hidden but for `ready`. `collapseFamilies` marks
// chains; `visibleModels` decides which of a chain are actually shown, and only the
// hidden members land in `superseded`. A graded view passes a `ready(provider,
// model)` predicate, and a ranked view a `shown` one: an elder is hidden only
// when SOME later generation up its chain is ready and shown — a successor the
// view holds out cannot retire anyone. Otherwise the elder is *pending* its
// nearest successor, and says so. Either way the label is the nearest successor.
export function supersessionReading(rows, { providerKey = () => "unqualified", isDenylisted = () => false, cloudSuffix = ":cloud", ready = () => true, shown = () => true } = {}) {
  const familyNames = new Map();
  for (const row of rows) {
    const provider = providerKey(row);
    const names = familyNames.get(provider) || new Set();
    names.add(row.model);
    familyNames.set(provider, names);
  }
  const superseded = new Map();
  const pending = new Map();
  for (const [provider, names] of familyNames) {
    const suffix = provider === "ollama" ? cloudSuffix : "";
    const families = collapseFamilies([...names].map((model) => ({ model })), suffix);
    const visible = new Set(visibleModels(families, { isDenylisted }).map((row) => row.model));
    const next = new Map(families.map((row) => [row.model, row.supersededBy]));
    // `ready` and `shown` are asked per provider+model so another provider's
    // grades for a shared name cannot retire this family's elder.
    const replaced = (model) => {
      const seen = new Set([model]);
      for (let s = next.get(model); s && !seen.has(s); s = next.get(s)) {
        if (!isDenylisted(s) && ready(provider, s) && shown(provider, s)) return true;
        seen.add(s);
      }
      return false;
    };
    for (const row of families) {
      if (!row.supersededBy || visible.has(row.model)) continue;
      const key = supersessionKey(provider, row.model);
      if (replaced(row.model)) superseded.set(key, row.supersededBy);
      else pending.set(key, row.supersededBy);
    }
  }
  return { superseded, pending };
}

// The hidden rows alone, for the callers that only drop them.
export function supersededByMap(rows, options) {
  return supersessionReading(rows, options).superseded;
}

// The same reading applied to a table: superseded rows leave, unless `keep` says
// otherwise — a card's base model is the unit every other row is a multiple of,
// so it is never the row that goes.
export function dropSuperseded(rows, { providerKey = () => "unqualified", keep = () => false, cloudSuffix = ":cloud", isDenylisted = () => false } = {}) {
  const superseded = supersededByMap(rows, { providerKey, cloudSuffix, isDenylisted });
  return rows.filter((row) => keep(row) || !superseded.has(supersessionKey(providerKey(row), row.model)));
}

// A successor takes over its elder's family once it has earned this many grades.
export const isReady = (n) => (n || 0) >= PROVISIONAL_N;

// Readiness from a set of graded cells: the n a model has actually earned, keyed
// by provider + model like the supersession reading itself. Never `provisional` —
// an outcome-only cell reads n=0 and provisional=false, which would pass.
export function readyFrom(cells, providerOf) {
  const graded = new Map(cells.map((cell) => [supersessionKey(providerOf(cell), cell.model), cell.n || 0]));
  return (provider, model) => isReady(graded.get(supersessionKey(provider, model)));
}

// The one hiding rule every ranked table applies — CLI --overall and aspect
// tables, the dashboard's overall list and leaders. Readiness is the overall n;
// `shown` is the view's own (the CLI holds needs-grades models out). Given an
// aspect's cells, a successor with no grade in that aspect hides nobody there:
// hiding the only graded row would empty the table.
export function rankedHiding(overallCells, { providerOf, cloudSuffix, shown = () => true, aspectCells } = {}) {
  const here = aspectCells && new Map(aspectCells.map((c) => [supersessionKey(providerOf(c), c.model), c.n || 0]));
  const shownHere = here ? (p, m) => shown(p, m) && (here.get(supersessionKey(p, m)) || 0) > 0 : shown;
  return supersessionReading(overallCells, { providerKey: providerOf, cloudSuffix, ready: readyFrom(overallCells, providerOf), shown: shownHere });
}

// The chip a young successor wears, in the one place its wording lives — the
// dashboard and `swarm perf` render the same sentence. Rank and verdicts are the
// elder's own; with neither there is nothing to claim but the generation.
export function successorPitch({ elder, rank, verdicts = [], n } = {}) {
  if (!elder) return `needs grades, n=${n ?? 0}`;
  const claims = verdicts.filter(Boolean);
  // Rank qualifies a verdict; alone it is a position on a list, not a reason.
  if (!claims.length) return `needs grades — newer generation of ${elder}`;
  if (rank != null) claims.unshift(`#${rank} overall`);
  return `needs grades — newer generation of ${elder} (${claims.join(", ")})`;
}
