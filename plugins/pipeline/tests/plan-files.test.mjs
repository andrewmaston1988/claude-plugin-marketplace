// plan-files.test.mjs — branch → plan mapping for the merge layer.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchSlug, step1IdentifyPlans } from "../skills/merge/scripts/plan-files.mjs";
import { featureOf } from "../skills/merge/scripts/run-merge.mjs";

test("step1 maps an interactive/<slug> branch to <plans-dir>/<slug>.md", (t) => {
  const plansDir = mkdtempSync(join(tmpdir(), "merge-plan-files-"));
  t.after(() => rmSync(plansDir, { recursive: true, force: true }));
  writeFileSync(join(plansDir, "swarm-wsl-friction-batch.md"), "# Plan\n");

  const branch = "interactive/swarm-wsl-friction-batch";
  const mapping = step1IdentifyPlans(null, "proj", [branch], { plansDir });

  equal(mapping[branch], join(plansDir, "swarm-wsl-friction-batch.md"));
});

test("branchSlug strips only the pipeline's session-branch prefixes", () => {
  equal(branchSlug("release/v2"), "release/v2");
  equal(branchSlug("wip/tooltips"), "wip/tooltips");
  equal(branchSlug("autonomous/x"), "x");
  equal(branchSlug("interactive/x"), "x");
  equal(branchSlug("bare"), "bare");
});

test("featureOf strips only the pipeline's session-branch prefixes", () => {
  equal(featureOf("interactive/swarm-wsl-friction-batch"), "swarm-wsl-friction-batch");
  equal(featureOf("autonomous/feat"), "feat");
  equal(featureOf("release/v2"), "release/v2");
  equal(featureOf("wip/tooltips"), "wip/tooltips");
  equal(featureOf("bare"), "bare");
});
