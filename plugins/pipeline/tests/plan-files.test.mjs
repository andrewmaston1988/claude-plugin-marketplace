// plan-files.test.mjs — branch → plan mapping for the merge layer.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchSlug, step1IdentifyPlans } from "../skills/merge/scripts/plan-files.mjs";
import { featureOf } from "../skills/merge/scripts/run-merge.mjs";
import { PIPELINE_DEFAULTS } from "../src/config-defaults.mjs";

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

const CONFIGURED_TYPES = { session_branch_types: ["autonomous", "interactive", "wip"] };
const RELEASE_WARNING_TYPES = { recognised_branch_types: ["autonomous", "interactive", "release"] };

test("branchSlug strips a branch type added to session_branch_types", () => {
  equal(branchSlug("wip/tooltips", CONFIGURED_TYPES), "tooltips");
  equal(branchSlug("wip/tooltips"), "wip/tooltips");
  equal(branchSlug("autonomous/x", {}), "x");
});

test("featureOf strips a branch type added to session_branch_types", () => {
  equal(featureOf("wip/tooltips", CONFIGURED_TYPES), "tooltips");
  equal(featureOf("wip/tooltips"), "wip/tooltips");
});

test("a configured session_branch_types list still strips the ordinary autonomous branch", () => {
  equal(branchSlug("autonomous/tooltips", CONFIGURED_TYPES), "tooltips");
  equal(branchSlug("interactive/tooltips", CONFIGURED_TYPES), "tooltips");
  equal(branchSlug("wip/tooltips", CONFIGURED_TYPES), "tooltips");
});

test("setup.md's session_branch_types example includes the defaults and strips both prefixes", () => {
  const setup = readFileSync(new URL("../skills/pipeline/setup.md", import.meta.url), "utf8");
  ok(/non-?empty[^.\n]*replac/i.test(setup), "setup.md states a non-empty list replaces the defaults");
  const blocks = [...setup.matchAll(/```json\n([\s\S]*?)```/g)];
  const example = blocks.map((m) => m[1]).find((body) => body.includes('"session_branch_types"'));
  ok(example, "setup.md has a JSON example containing session_branch_types");
  const { session_branch_types: types } = JSON.parse(example);
  ok(types.includes("autonomous"), "example keeps autonomous");
  ok(types.includes("interactive"), "example keeps interactive");
  ok(types.includes("wip"), "example adds the custom prefix");
  equal(branchSlug("autonomous/tooltips", { session_branch_types: types }), "tooltips");
  equal(branchSlug("wip/tooltips", { session_branch_types: types }), "tooltips");
});

test("step1 maps a configured session branch type to its plan", (t) => {
  const plansDir = mkdtempSync(join(tmpdir(), "merge-plan-files-"));
  t.after(() => rmSync(plansDir, { recursive: true, force: true }));
  writeFileSync(join(plansDir, "tooltips.md"), "# Plan\n");

  const branch = "wip/tooltips";
  const mapping = step1IdentifyPlans(null, "proj", [branch], { plansDir, _config: CONFIGURED_TYPES });

  equal(mapping[branch], join(plansDir, "tooltips.md"));
});

const EMPTY_SESSION_TYPES = { session_branch_types: [] };

// Non-interactive setup can persist an empty prefix list. Merge must treat it the
// way the queue lint does: an empty list falls back to the default session types.
function fakeRowDb(rows) {
  return { prepare: () => ({ get: (_project, feature) => rows[feature] ?? null }) };
}

test("step1 row lookup falls back to the default session types for an empty list", (t) => {
  const plansDir = mkdtempSync(join(tmpdir(), "merge-plan-files-"));
  t.after(() => rmSync(plansDir, { recursive: true, force: true }));
  const planFile = join(plansDir, "feat.md");
  writeFileSync(planFile, "# Plan\n");

  const branch = "autonomous/feat";
  const mapping = step1IdentifyPlans(fakeRowDb({ feat: { plan_file: planFile } }), "proj", [branch], {
    plansDir, _config: EMPTY_SESSION_TYPES,
  });

  equal(mapping[branch], planFile);
});

test("featureOf falls back to the default session types for an empty list", () => {
  equal(featureOf("autonomous/feat", EMPTY_SESSION_TYPES), "feat");
});

test("widening the warning default does not widen merge's stripping", () => {
  const original = PIPELINE_DEFAULTS.recognised_branch_types;
  PIPELINE_DEFAULTS.recognised_branch_types = [...original, "release"];
  try {
    equal(branchSlug("release/v2", {}), "release/v2");
  } finally {
    PIPELINE_DEFAULTS.recognised_branch_types = original;
  }
});

test("step1 does not pick a sibling plan for an operator release branch", (t) => {
  const plansDir = mkdtempSync(join(tmpdir(), "merge-plan-files-"));
  t.after(() => rmSync(plansDir, { recursive: true, force: true }));
  writeFileSync(join(plansDir, "v2-migration.md"), "# Plan\n");

  const branch = "release/v2";
  for (const _config of [undefined, RELEASE_WARNING_TYPES]) {
    const mapping = step1IdentifyPlans(null, "proj", [branch], { plansDir, _config });
    equal(mapping[branch], null);
  }
});
