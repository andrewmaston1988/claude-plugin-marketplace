// `swarm validate` — loads a manifest, checks it, and prints its approval preview: the seat
// checks, the worst-case leaf count, and with --resolved the full resolved document. A manifest
// that passes is marked validated for `run`.
import { join } from "node:path";
import { getConfig, swarmHome } from "../src/config.mjs";
import { loadManifest, effectivePlanDoc } from "../src/manifest.mjs";
import { modelRoster } from "../src/roster.mjs";
import { defaultProviderRegistry } from "../src/default-providers.mjs";
import { refuseUnplaceableProviders } from "../src/provider-host-check.mjs";
import { seatCheck } from "../src/seat-check.mjs";
import { loadCorpus, estimateRun, formatEstimate, leafCounts, integrateCaps } from "../src/estimate.mjs";
import { contractSummaryLines } from "../src/validate-summary.mjs";
import { markValidated, clearValidated } from "../src/validated.mjs";
import { loadPathMap, toLogical } from "../src/path-map.mjs";
import { out, err } from "../src/ui.mjs";

// The preview shows the operator's own spellings; the run manifest on disk stays physical.
export function logicalPreview(doc, map) {
  if (!map) return doc;
  const back = (p) => toLogical(map, p);
  const mustRead = (list) => list.map((e) => {
    if (typeof e === "string") return back(e);
    if (!e || typeof e !== "object" || Array.isArray(e)) return e;
    return { ...e, ...(typeof e.path === "string" && { path: back(e.path) }), ...(typeof e.index === "string" && { index: back(e.index) }) };
  });
  const node = (d) => {
    const o = { ...d };
    for (const k of ["cwd", "resultsDir", "outputDir"]) if (typeof o[k] === "string") o[k] = back(o[k]);
    if (Array.isArray(o.mustRead)) o.mustRead = mustRead(o.mustRead);
    if (Array.isArray(o.tasks)) o.tasks = o.tasks.map(node);
    if (Array.isArray(o.child)) o.child = o.child.map(node);
    return o;
  };
  return node(doc);
}

const seatRefusalText = (r) =>
  `task '${r.leaf}': seats ${r.model} (overall ${r.wtd.toFixed(2)} n=${r.n}), dominated by ${r.dominatedBy} — `
  + `seat ${r.dominatedBy} or a frontier model, or add "seatReason": "<why this seat>" to ${r.digest ? "the digest block" : "the task"}, `
  + `e.g. "seatReason": "cross-family verifier: every non-deepseek ollama model is dominated"`;

export async function cmdValidate(rest, { parseArgsFlag, resolveManifestRef, usageHeadroom, writeRosterErrors }) {
  const cfg = getConfig();
  const args = parseArgsFlag(rest);
  const ref = resolveManifestRef(rest[0]);
  const fromRegistry = ref.source !== "path";
  const roster = modelRoster({ config: cfg, env: process.env, registry: defaultProviderRegistry() });
  writeRosterErrors(roster.errors, err);
  const plan = loadManifest(ref.path, cfg, process.cwd(), { args, fromRegistry, headroom: await usageHeadroom(cfg), cache: roster.models, previewResume: true, ...(fromRegistry && { ref: rest[0] }) });
  if (await refuseUnplaceableProviders(plan, cfg, err, args)) return 1;
  // The seats are read before the first line: `manifest OK` is the approval, and
  // a refused seat is not approved — so it is never printed above the refusal.
  const seats = await seatCheck(plan, cfg);
  if (!seats.refusals.length) out(`manifest OK: ${plan.tasks.length} task(s)${plan.digest ? " + digest" : ""}`);
  for (const warning of plan.warnings || []) out(`warning: ${warning}`);
  // The preview IS the approval: with forEach, compute steps or composition in play,
  // show the worst-case leaf count the caps permit before anything runs.
  const fans = plan.tasks.filter((t) => t.forEach && !t.childPlan);
  const computes = plan.tasks.filter((t) => t.compute);
  const composed = plan.tasks.filter((t) => t.childPlan);
  if (fans.length || computes.length || composed.length) {
    const leaves = [...leafCounts(plan.tasks, undefined).values()].reduce((a, b) => a + b, 0);
    const caps = [
      ...fans.map((t) => `${t.id} ≤ ${t.forEach.maxItems}`),
      ...composed.map((t) => {
        const n = t.childPlan.tasks.filter((c) => c.compute === undefined).length;
        return t.forEach ? `${t.id} ≤ ${t.forEach.maxItems} × ${n} child leaves` : `${t.id} = ${n} child leaves`;
      }),
      ...integrateCaps(plan.tasks),
    ].join(", ");
    const label = composed.length ? "expansion" : "forEach expansion";
    out(`worst case: up to ${leaves} leaves${caps ? ` after ${label} (${caps})` : ""}${computes.length ? ` · ${computes.length} compute step(s), zero tokens` : ""}`);
  }
  // The contract the approval is buying: shape, citations, reading and output check.
  for (const line of contractSummaryLines(plan.tasks)) out(line);
  // The consent line: worst-case leaves × historical per-model medians.
  out(formatEstimate(estimateRun(plan.tasks, plan.digest, loadCorpus(join(swarmHome(), "runs")))));
  if (plan.host) out(`host: ${plan.host} (manifest)`);
  for (const line of seats.lines) out(line);
  // A refusal stops here and revokes any earlier pass: the marker `run` reads is
  // written only past this point, so the same bytes are refused by `run` too.
  if (seats.refusals.length) {
    clearValidated(plan, args);
    err("manifest validation failed:");
    for (const refusal of seats.refusals) err(`  - ${seatRefusalText(refusal)}`);
    return 1;
  }
  out(`resultsDir: ${plan.resultsDir}`);
  // The gate-preview contract for named/parameterized runs: print the fully
  // resolved document (args substituted, children expanded) LAST, so the whole
  // tail of stdout is the JSON being approved. Every leaf's model and prompt
  // must be visible here.
  if (rest.includes("--resolved")) {
    out("resolved manifest:");
    out(JSON.stringify(logicalPreview(effectivePlanDoc(plan), loadPathMap()), null, 2));
  }
  return markValidated(plan, args);
}
