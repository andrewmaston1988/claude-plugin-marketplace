// One validation + preview path: `run` prints it, then re-runs it quietly on
// `--confirm`. Kept out of the verb so preview and confirm cannot drift.
import { getConfig, swarmHome } from "./config.mjs";
import { loadManifest, effectivePlanDoc } from "./manifest.mjs";
import { unstartedRunSkeleton } from "./engine-lock.mjs";
import { readRoots } from "./worktree.mjs";
import { modelRoster } from "./roster.mjs";
import { defaultProviderRegistry } from "./default-providers.mjs";
import { refuseUnplaceableProviders } from "./provider-host-check.mjs";
import { seatCheck } from "./seat-check.mjs";
import { loadCorpus, estimateRun, formatEstimate, leafCounts, integrateCaps } from "./estimate.mjs";
import { contractSummaryLines } from "./validate-summary.mjs";
import { changedFinished, changedFinishedRefusal } from "./resume-preview.mjs";
import { cursorShellAllowLine } from "./cursor.mjs";
import { codexWriteLines } from "./codex-write-preview.mjs";
import { out, err } from "./ui.mjs";

const seatRefusalText = (r) =>
  `task '${r.leaf}': seats ${r.model} (overall ${r.wtd.toFixed(2)} n=${r.n}), dominated by ${r.dominatedBy} — `
  + `seat ${r.dominatedBy} or a frontier model, or add "seatReason": "<why this seat>" to ${r.digest ? "the digest block" : "the task"}, `
  + `e.g. "seatReason": "cross-family verifier: every non-deepseek ollama model is dominated"`;

export async function validatePlan(rest, { parseArgsFlag, resolveManifestRef, usageHeadroom, writeRosterErrors, quiet = false } = {}) {
  const cfg = getConfig();
  const args = parseArgsFlag(rest);
  const ref = resolveManifestRef(rest[0]);
  const fromRegistry = ref.source !== "path";
  const roster = modelRoster({ config: cfg, env: process.env, registry: defaultProviderRegistry() });
  writeRosterErrors(roster.errors, err);
  // The skeleton classifier is injected from above the loader: engine-lock owns the
  // liveness rule, and manifest.mjs must not import that stack (it would close a cycle).
  const plan = loadManifest(ref.path, cfg, process.cwd(), { args, fromRegistry, headroom: await usageHeadroom(cfg), cache: roster.models, previewResume: true, isSkeleton: unstartedRunSkeleton, ...(fromRegistry && { ref: rest[0] }) });
  if (await refuseUnplaceableProviders(plan, cfg, err, args)) return { code: 1, plan, args };
  // The seats are read before the first line: `manifest OK` is the approval, and
  // a refused seat is not approved — so it is never printed above the refusal.
  const seats = await seatCheck(plan, cfg);
  const finished = changedFinished(plan);
  const failed = seats.refusals.length || finished.length;
  if (!failed) out(`manifest OK: ${plan.tasks.length} task(s)${plan.digest ? " + digest" : ""}`);
  for (const warning of plan.warnings || []) out(`warning: ${warning}`);
  if (!quiet) {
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
    out(formatEstimate(estimateRun(plan.tasks, plan.digest, loadCorpus(readRoots(swarmHome())))));
    if (plan.host) out(`host: ${plan.host} (manifest)`);
    if (plan.tasks.some((t) => t.provider === "cursor" || t.childPlan?.tasks?.some((c) => c.provider === "cursor"))) out(cursorShellAllowLine());
    for (const line of codexWriteLines(plan.tasks, cfg)) out(line);
    for (const line of seats.lines) out(line);
  }
  if (failed) {
    err("manifest validation failed:");
    for (const refusal of seats.refusals) err(`  - ${seatRefusalText(refusal)}`);
    if (finished.length) err(`  - ${changedFinishedRefusal(plan.resultsDir, finished)}`);
    return { code: 1, plan, args };
  }
  if (!quiet) {
    out(`resultsDir: ${plan.resultsDir}`);
    // The gate-preview contract for named/parameterized runs: print the fully
    // resolved document (args substituted, children expanded) LAST, so the whole
    // tail of stdout is the JSON being approved. Every leaf's model and prompt
    // must be visible here.
    if (rest.includes("--resolved")) {
      out("resolved manifest:");
      out(JSON.stringify(effectivePlanDoc(plan), null, 2));
    }
  }
  return { code: 0, plan, args };
}
