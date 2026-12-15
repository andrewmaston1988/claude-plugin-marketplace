// plan-files.test.mjs — branch → plan mapping for the merge layer.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { step1IdentifyPlans } from "../skills/merge/scripts/plan-files.mjs";
import { featureOf } from "../skills/merge/scripts/run-merge.mjs";

test("step1 maps an interactive/<slug> branch to <plans-dir>/<slug>.md", (t) => {
  const plansDir = mkdtempSync(join(tmpdir(), "merge-plan-files-"));
  t.after(() => rmSync(plansDir, { recursive: true, force: true }));
  writeFileSync(join(plansDir, "swarm-wsl-friction-batch.md"), "# Plan\n");

  const branch = "interactive/swarm-wsl-friction-batch";
  const mapping = step1IdentifyPlans(null, "proj", [branch], { plansDir });

  equal(mapping[branch], join(plansDir, "swarm-wsl-friction-batch.md"));
});

test("featureOf strips any <type>/ prefix", () => {
  equal(featureOf("interactive/swarm-wsl-friction-batch"), "swarm-wsl-friction-batch");
  equal(featureOf("autonomous/feat"), "feat");
  equal(featureOf("bare"), "bare");
});
