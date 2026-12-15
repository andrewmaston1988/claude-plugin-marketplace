// ── Resolution helpers (Steps 1, 1.5) ─────────────────────────────────────────
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { queryRow } from "./pipeline-query.mjs";
import { planTargetBranch } from "../../../src/plans/target-branch.mjs";
import { branchSlug } from "./plan-files.mjs";
import {
  gitQuery as git, parseRemoteHead, staleDefaultRefusal, unconfirmedDefaultRefusal,
} from "./rebase.mjs";

// The plan's annotation, read from the file the row points at (else <feature>.md), in the
// plans dir and then complete/ — a resumed merge runs after the archival move. Null when
// there is no plans dir, no plan file, or no annotation.
function planTargetOf(project, feature, plansDir) {
  if (!plansDir) return null;
  const planFile = queryRow(project, feature, "plan_file");
  const stem = planFile ? String(planFile).split(/[/\\]/).pop() : `${feature}.md`;
  for (const dir of [plansDir, join(plansDir, "complete")]) {
    const path = join(dir, stem);
    if (!existsSync(path)) continue;
    try { return planTargetBranch(readFileSync(path, "utf8")); } catch { return null; }
  }
  return null;
}

// The resolved target AND the tier that supplied it. /merge's own order, which is not
// queue-plan's: the row is the normalised copy of the annotation, so it must not lose to
// the raw text it may have been set to correct. The tier is named in the refusal below.
export function resolveTarget(project, feature, projectDir, explicit, opts = {}) {
  if (typeof explicit === "string" && explicit.length > 0) return { branch: explicit, tier: "flag" };

  const override = queryRow(project, feature, "target_branch");
  if (override) return { branch: override, tier: "row" };

  // A plan naming the branch it works ON must not become the branch it merges INTO — the
  // guard merge.mjs applies to a row value and queue.mjs applies before storing one.
  const planBranch = planTargetOf(project, feature, opts.plansDir);
  const source = opts.sourceBranch ?? `autonomous/${feature}`;
  if (planBranch && !planBranch.startsWith("autonomous/") && planBranch !== source) {
    return { branch: planBranch, tier: "plan" };
  }

  // Confirm the default with the remote (`ls-remote --symref`, no gh dependency): a
  // local origin/HEAD can be stale, and the remote's answer wins on disagreement.
  const runGit = opts.git ?? git;
  const remote = parseRemoteHead(runGit(["ls-remote", "--symref", "origin", "HEAD"], projectDir));
  if (remote) return { branch: remote, tier: "default" };
  // Only a local ref and no remote answer: it may be the stale value this guards against.
  const localRef = runGit(["symbolic-ref", "refs/remotes/origin/HEAD"], projectDir);
  if (localRef) return { branch: null, tier: "default", error: staleDefaultRefusal(localRef.split("/").pop()) };
  // An origin that gave no answer has no confirmed default; fall back only when none exists.
  if (runGit(["remote"], projectDir).split(/\r?\n/).includes("origin")) {
    return { branch: null, tier: "default", error: unconfirmedDefaultRefusal() };
  }
  return { branch: runGit(["config", "init.defaultBranch"], projectDir) || "main", tier: "default" };
}

// The branch alone, for callers with no use for the tier.
export function resolveTargetBranch(project, feature, projectDir, explicit, opts) {
  return resolveTarget(project, feature, projectDir, explicit, opts).branch;
}

export function featureOf(branch, _config) {
  return branchSlug(String(branch), _config);
}
