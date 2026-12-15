// Predictive run estimates: worst-case leaf counts × historical per-model
// medians from past runs' summary.json files. Consent infrastructure — the
// estimate sits on the approval surface (validate + run start), projects once
// mid-run, and is compared against actuals at close. Never a guess: models
// with no history are named as uncounted, a fully cold corpus yields null.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { workTokens } from "./stream.mjs";
import { formatTokens } from "./results.mjs";
import { modelKey, identityOf } from "./contracts.mjs";
import { isAgentless } from "./manifest.mjs";
import { sizeReads } from "./manifest-context-fit.mjs";
import { createDefaultProviderRegistry } from "./providers.mjs";

// A ratio learned from fewer rows is not a trend; those models keep the flat median.
export const MIN_RATIO_SAMPLES = 3;

export function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const push = (map, key, v) => {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(v);
};

// New corpus entries use the canonical provider/model key. The compatibility
// lookup lets old callers continue asking for `.get("sonnet")` when exactly
// one qualified history exists, without storing a second copy that could
// collide with a newly discovered provider.
class ProviderModelMap extends Map {
  get(key) {
    const direct = super.get(key);
    if (direct !== undefined || super.has(key)) return direct;
    if (typeof key !== "string") return undefined;
    const matches = [...super.entries()].filter(([candidate]) => {
      try { return Array.isArray(JSON.parse(candidate)) && JSON.parse(candidate)[1] === key; } catch { return false; }
    });
    return matches.length === 1 ? matches[0][1] : undefined;
  }

  has(key) {
    if (super.has(key)) return true;
    return this.get(key) !== undefined;
  }
}

function keyOf(identity) {
  return identity.provider ? modelKey(identity.provider, identity.model) : JSON.stringify([null, identity.model]);
}

// Bytes a leaf is given to read at plan time: its prompt plus its mustRead.
// Undefined when any of that can only be sized at dispatch (a {{resultPath:}},
// a worktree leaf, an unreadable path) — guessing there would under-price the
// verifiers that read the most.
export function inputBytesOf(t) {
  if (isAgentless(t)) return undefined;
  const { bytes, partial } = sizeReads(t);
  if (partial) return undefined;
  return Buffer.byteLength(String(t.prompt ?? "")) + bytes;
}

function shownIdentity(identity) {
  return identity.explicit && identity.provider ? `${identity.provider}/${identity.model}` : identity.model;
}

// Walk runsRoot/<encoded-repo-toplevel>/<run>/summary.json (two fixed levels, cross-
// project — per-model cost is a property of the model, not the repo). Rows
// need state ok + a real model + tokens; pre-D1 summaries lack `model` and
// simply don't contribute. Every read is best-effort.
// A provider bills real dollars only when its adapter declares it — the
// registry is the single home of that fact. An unknown or unregistered
// provider never bills.
function billsInUsdViaRegistry(registry, provider) {
  if (!provider) return false;
  try {
    return registry.capability(provider, "billsInUsd")?.() === true;
  } catch {
    return false;
  }
}

export function loadCorpus(runsRoot, { providerRegistry } = {}) {
  const registry = providerRegistry || createDefaultProviderRegistry();
  const tokens = new ProviderModelMap();
  const costUsd = new ProviderModelMap();
  const ratio = new ProviderModelMap();
  let l1 = [];
  try { l1 = readdirSync(runsRoot); } catch { return { tokens, costUsd, ratio }; }
  for (const a of l1) {
    let l2 = [];
    try { l2 = readdirSync(join(runsRoot, a)); } catch { continue; }
    for (const b of l2) {
      let summary;
      try { summary = JSON.parse(readFileSync(join(runsRoot, a, b, "summary.json"), "utf8")); } catch { continue; }
      for (const row of summary?.tasks || []) {
        if (row?.state !== "ok" || typeof row.model !== "string" || isAgentless(row) || !row.tokens) continue;
        const identity = identityOf(row);
        const work = workTokens(row.tokens);
        push(tokens, keyOf(identity), work);
        // Rows from before inputBytes existed still feed tokens; they cannot
        // teach a per-byte ratio, so the ratio path warms up as runs land.
        if (row.inputBytes > 0) push(ratio, keyOf(identity), work / row.inputBytes);
        // costUsd is real only for a provider that bills in USD — its adapter's
        // billsInUsd capability, the registry being the single home of that
        // fact. On a :cloud row the CLI applies its own price table
        // to token counts, but the provider bills on subscription/GPU cycles with
        // no token->$ mapping — that dollar figure is fiction, and feeding it to
        // the estimator would fabricate the cost the operator consents against.
        // Tokens (above) are real for every model.
        const billed = row.costClassification === "billed" || row.costObservation?.classification === "billed";
        // identity.provider already resolves "claude" whether the row recorded it or the
        // model name implies it; an extra !row.provider would exclude the recorded case,
        // which is every row a normalised manifest writes.
        if (Number.isFinite(row.costUsd) && (billsInUsdViaRegistry(registry, identity.provider) || billed)) {
          push(costUsd, keyOf(identity), row.costUsd);
        }
      }
    }
  }
  return { tokens, costUsd, ratio };
}

// Worst-case leaf counts per model: forEach counts maxItems (the cap IS the
// approval), compute counts zero, the digest is one more leaf of its model.
// A manifest node contributes its child's leaves (× maxItems under forEach) —
// the approval invariant survives composition. Exported: the validate preview
// counts from the same table the estimate does.
export function leafCounts(tasks, digest) {
  const counts = new Map();
  const add = (model, n) => counts.set(model, (counts.get(model) || 0) + n);
  for (const t of tasks) {
    if (isAgentless(t)) continue;
    const mult = t.forEach ? t.forEach.maxItems : 1;
    if (t.childPlan) {
      for (const c of t.childPlan.tasks) {
        if (isAgentless(c)) continue;
        add(c.model, mult * (c.forEach ? c.forEach.maxItems : 1));
      }
      continue;
    }
    add(t.model, mult);
  }
  if (digest?.model) add(digest.model, 1);
  return counts;
}

// integrate.from naming a forEach parent is a variable-width join: the cap on
// what it can fold in is the parent's own maxItems. Named separately from
// leafCounts because integrate is agentless (no model, no token cost) — this
// is a branch-count warning for the validate preview, not a spend estimate.
export function integrateCaps(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const lines = [];
  for (const t of tasks) {
    if (!t.integrate) continue;
    for (const srcId of t.integrate.from) {
      const src = byId.get(srcId);
      if (src?.forEach) lines.push(`${t.id} ≤ ${src.forEach.maxItems} branches (${srcId} forEach)`);
    }
  }
  return lines;
}

// -> null when no counted model has history, else { tokens, usd?, counted, unknown }.
// usd appears only with full coverage: no unknown models, cost samples for
// every counted one — synthetic dollars for subscription corpora are noise.
export function estimateRun(tasks, digest, corpus) {
  const counted = [];
  const unknown = [];
  const counts = new Map();
  const add = (task, leaves) => {
    if (isAgentless(task)) return;
    const identity = identityOf(task);
    const key = keyOf(identity);
    // A plan-time stamp lets the run's estimate and its summary share one
    // sizing; a task the caller did not stamp is sized here.
    const bytes = task?.inputBytes > 0 ? task.inputBytes : inputBytesOf(task);
    const sized = bytes > 0 ? leaves : 0;
    const current = counts.get(key);
    if (current) {
      current.leaves += leaves;
      current.sizedLeaves += sized;
      current.inputBytes += sized ? bytes * leaves : 0;
    } else {
      counts.set(key, { ...identity, leaves, sizedLeaves: sized, inputBytes: sized ? bytes * leaves : 0 });
    }
  };
  for (const t of tasks) {
    if (isAgentless(t)) continue;
    const mult = t.forEach ? t.forEach.maxItems : 1;
    if (t.childPlan) {
      for (const c of t.childPlan.tasks) add(c, mult * (c.forEach ? c.forEach.maxItems : 1));
    } else add(t, mult);
  }
  if (digest?.model) add(digest, 1);

  const lookup = (map, identity) => {
    const qualified = map?.get(keyOf(identity));
    if (qualified !== undefined) return qualified;
    // A model-only corpus supplied by an old caller is safe only for a
    // model-only task. Explicit provider identity must never fall through and
    // borrow another provider's samples.
    return identity.explicit ? undefined : map?.get(identity.model);
  };
  let flatLeaves = 0;
  let tokens = 0;
  for (const identity of counts.values()) {
    const samples = lookup(corpus.tokens, identity);
    const output = identity.explicit && identity.provider ? { provider: identity.provider, model: identity.model } : { model: identity.model };
    if (!samples?.length) {
      unknown.push({ ...output, leaves: identity.leaves });
      continue;
    }
    const ratios = lookup(corpus.ratio, identity);
    const ratioPriced = identity.sizedLeaves > 0 && ratios?.length >= MIN_RATIO_SAMPLES;
    const flat = ratioPriced ? identity.leaves - identity.sizedLeaves : identity.leaves;
    flatLeaves += flat;
    tokens += flat * median(samples) + (ratioPriced ? median(ratios) * identity.inputBytes : 0);
    counted.push({ ...output, leaves: identity.leaves, perLeaf: median(samples) });
  }
  if (!counted.length) return null;
  const est = { tokens, counted, unknown, flatLeaves };
  if (!unknown.length && counted.every((c) => lookup(corpus.costUsd, identityOf(c))?.length)) {
    est.usd = counted.reduce((n, c) => n + c.leaves * median(lookup(corpus.costUsd, identityOf(c))), 0);
  }
  return est;
}

// Linear projection over completed leaves; unit-agnostic (tokens or dollars).
// Null under 2 completed — one leaf is not a trend.
export function projectRun({ spent, completed, remaining }) {
  if (completed < 2) return null;
  return spent + (spent / completed) * remaining;
}

export function formatEstimate(est) {
  if (!est) return "estimate: none (no run history yet)";
  let line = `estimated ~${formatTokens(est.tokens)} tokens`;
  if (est.usd != null) line += ` · ~$${est.usd.toFixed(2)}`;
  if (est.flatLeaves > 0) line += ` · ${est.flatLeaves} leaves at flat per-leaf median — input size not reflected`;
  if (est.unknown.length) {
    const leaves = est.unknown.reduce((n, u) => n + u.leaves, 0);
    line += ` (no history for: ${est.unknown.map((u) => u.provider ? `${u.provider}/${u.model}` : u.model).join(", ")} — ${leaves} leaves uncounted)`;
  }
  return line;
}
