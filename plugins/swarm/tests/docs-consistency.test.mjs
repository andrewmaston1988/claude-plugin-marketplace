import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const refs = join(root, "plugins", "swarm", "skills", "swarm", "references");

const read = (name) => readFileSync(join(refs, name), "utf8");
const skill = () => readFileSync(join(root, "plugins", "swarm", "skills", "swarm", "SKILL.md"), "utf8");
// The user-facing doc set: the README plus every page under docs/.
const swarmDir = join(root, "plugins", "swarm");
const userDocs = () => [
  ["README.md", readFileSync(join(swarmDir, "README.md"), "utf8")],
  ...readdirSync(join(swarmDir, "docs")).filter((f) => f.endsWith(".md")).sort()
    .map((f) => [`docs/${f}`, readFileSync(join(swarmDir, "docs", f), "utf8")]),
];

test("swarm reference docs do not restate roster token arithmetic", () => {
  const roster = read("reading-the-roster.md");

  // Two needles, because one only catches the phrasing that was deleted: any
  // restatement of which buckets the column sums is the drift this forbids.
  ok(
    !roster.includes("tokenTotal"),
    "reading-the-roster.md must not name tokenTotal — which buckets it sums is the command's business, not the doc's",
  );
  ok(
    !/input\s*\+\s*output\s*\+\s*cacheCreation/.test(roster),
    "reading-the-roster.md must not restate the token bucket arithmetic",
  );
  const skill = readFileSync(new URL("../skills/swarm/SKILL.md", import.meta.url), "utf8");
  ok(!/tokenTotal|workTokens/.test(skill), "SKILL.md must not name the token functions");
  ok(!/input\s*\+\s*output\s*\+\s*cacheCreation/.test(skill), "SKILL.md must not restate the token bucket arithmetic");
});

// R8: item 14 ships every provider disabled until setup writes the roots, so an
// unconfigured install refuses everything. The check has to be the FIRST thing in the
// skill, before the prose that assumes a configured engine.
test("SKILL.md opens with the unconfigured check, before anything else", () => {
  const text = skill();
  const setupArg = text.split("\n").findIndex((l) => l.trimStart().startsWith("**`setup`**"));
  ok(setupArg > -1, "SKILL.md must keep its `setup` argument line");
  // Everything from the argument line to the next section heading is the opening.
  const after = text.split("\n").slice(setupArg + 1).join("\n").split(/\n## /)[0];
  const check = after.split(/\n\s*\n/).find((p) => p.trim());
  ok(check, "SKILL.md must carry a check straight after the `setup` argument line");
  ok(check.includes("config.json"), `the check must name the missing file; got: ${check}`);
  ok(check.includes("allowedRoots"), `the check must name the empty-roots case; got: ${check}`);
  ok(check.includes("references/setup.md"), `the check must route to the setup reference; got: ${check}`);
});

test("SKILL.md and the README/docs promise the dispatch gate on both hosts, never that Codex skips hooks", () => {
  const text = skill();
  const claim = text.split(/\n\s*\n/).find((p) => p.includes("dispatch gate denies"));
  ok(claim, "SKILL.md must state what the dispatch gate enforces");
  ok(claim.includes("Claude Code") && claim.includes("Codex"), `the gate promise must name both hosts; got: ${claim}`);

  // Codex runs plugin hooks (probed live); the old claim that it could not is banned by
  // its own vocabulary, so a true trust caveat ("do not fire until trusted") still passes.
  const lie = /declares none|declare them yet|plugin_hooks|server-controlled/i;
  for (const [name, doc] of [["SKILL.md", text], ...userDocs()]) {
    const hit = doc.split(/\n\s*\n/).find((p) => /codex/i.test(p) && lie.test(p));
    ok(!hit, `${name} must not claim Codex skips swarm's hooks; got: ${hit}`);
  }
});

test("swarm reference docs keep the guidance no command prints", () => {
  const roster = read("reading-the-roster.md");

  const required = [
    ["reading-the-roster.md", roster, "⚠ quiet"],
    // Each state tag on its own line, so deleting one bites rather than sliding
    // past a surviving "States:" prefix.
    ["reading-the-roster.md", roster, "`failed`"],
    ["reading-the-roster.md", roster, "`rate-limited`"],
    ["reading-the-roster.md", roster, "`quota`"],
    ["reading-the-roster.md", roster, "`retrying`"],
    ["reading-the-roster.md", roster, "`blocked`"],
    ["reading-the-roster.md", roster, "There is no per-leaf kill."],
    ["reading-the-roster.md", roster, "Pathological leaves are real"],
    ["reading-the-roster.md", roster, "Red flags — you are about to interfere with a healthy run"],
    ["reading-the-roster.md", roster, "A leaf ended and produced no commit — recover, never kill"],
    // The recovery procedure is pinned by its body, not just its heading and date.
    ["reading-the-roster.md", roster, "2026-07-15"],
    ["reading-the-roster.md", roster, "re-dispatch a FRESH manifest name"],
    ["reading-the-roster.md", roster, "Rationalisations that preceded the real incident"],
    ["reading-the-roster.md", roster, "`costUsd`"],
    ["reading-the-roster.md", roster, "The activity cell"],
    ["reading-the-roster.md", roster, "One leaf far slower than its siblings"],
  ];

  for (const [file, content, needle] of required) {
    ok(content.includes(needle), `${file} must keep: ${needle}`);
  }
});

const swarmRoot = join(root, "plugins", "swarm");
const skillsRoot = join(swarmRoot, "skills");
const source = (name) => readFileSync(join(swarmRoot, name), "utf8");

function skillFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? skillFiles(path) : [path];
  });
}

test("retired model-selection reference is absent", () => {
  ok(!existsSync(join(refs, "model-selection.md")), "model-selection.md must be deleted");
});

test("no swarm skill links the retired model-selection reference", () => {
  const links = skillFiles(skillsRoot).filter((path) => /\.(md|mjs)$/.test(path) && readFileSync(path, "utf8").includes("model-selection.md"));
  ok(links.length === 0, `skills still link model-selection.md: ${links.join(", ")}`);
});

test("perf legend seats from the frontier, never by quality divided by cost", () => {
  const legend = source("scripts/cmd-perf.mjs").match(/const LEGEND = "([^"]+)";/)?.[1] || "";
  ok(legend.includes("seat from the frontier, never by quality÷cost"), `legend lacks the seating rule: ${legend}`);
});

test("perf legend calls an em dash unmeasured, not free", () => {
  const legend = source("scripts/cmd-perf.mjs").match(/const LEGEND = "([^"]+)";/)?.[1] || "";
  ok(legend.includes("— unmeasured, not free"), `legend mislabels unmeasured cost: ${legend}`);
  ok(source("scripts/swarm.mjs").includes("(swarm cost) · — unmeasured, not free\"));"), "the swarm models footer reads the dash the same way");
});

test("setup routes an empty graded record to model descriptions", () => {
  const setup = read("setup.md");
  ok(setup.includes("swarm models") && setup.includes("descriptions"), "setup must route to swarm models descriptions");
  ok(!setup.includes("the tier guide routes models"), "setup must retire the tier-guide fallback");
});

test("swarm procedure preserves the Claude capability exception", () => {
  const step = skill().split("\n").find((line) => line.startsWith("1. **Discover models**")) || "";
  ok(step.includes("Claude tier") && step.includes("capability"), `step 1 lacks the Claude-tier capability exception: ${step}`);
});

test("swarm procedure falls back to descriptions without grades", () => {
  const step = skill().split("\n").find((line) => line.startsWith("1. **Discover models**")) || "";
  ok(step.includes("no graded record") && step.includes("swarm models") && step.includes("descriptions"), `step 1 lacks the no-graded-record fallback: ${step}`);
});

test("setup walks leaf MCP servers through swarm mcp set", () => {
  const setup = read("setup.md");
  for (const needle of [
    "swarm mcp list --json",
    "swarm mcp set --off",
    "Do any other repos get the turned-off tools?",
    "--repo <repo>=<servers>",
    '--repo "rts-mobile=blender"',
  ]) {
    ok(setup.includes(needle), `setup.md must keep: ${needle}`);
  }
  ok(/^### Stage 7e —/m.test(setup), "Stage 7e must be a stage the walk reaches");
});

test("setup walks leaf plugins through swarm plugins set", () => {
  const setup = read("setup.md");
  for (const needle of [
    "swarm plugins list --json",
    "swarm plugins set --off",
    "Do any other repos get the turned-off plugins?",
    "--repo <repo>=<plugins>",
    "swarm@",
    "An empty answer is a real answer",
  ]) {
    ok(setup.includes(needle), `setup.md must keep: ${needle}`);
  }
  ok(/^### Stage 7f —/m.test(setup), "Stage 7f must be a stage the walk reaches");
});

test("config-keys.md's projects row describes the optional hooks, mcp and plugins keys", () => {
  const keys = read("config-keys.md");
  ok(keys.includes("{ name, hooks?, mcp?, plugins? }"), "the projects row must describe all four fields");
  ok(keys.includes("| `mcp` |"), "config-keys.md must carry its own `mcp` row");
  ok(keys.includes("| `plugins` |"), "config-keys.md must carry its own `plugins` row");
  ok(keys.includes("Stage 7e") && keys.includes("Stage 7f"), "the projects row must point at the MCP and plugin stages");
});

test("row 13: docs/results-and-recovery.md names the port nudge and that pruneNudge silences both", () => {
  const doc = readFileSync(new URL("../docs/results-and-recovery.md", import.meta.url), "utf8");
  const paragraph = doc.split(/\r?\n\r?\n/).find((p) => p.includes("port nudge")) || "";
  ok(paragraph, "docs/results-and-recovery.md must name the port nudge");
  ok(paragraph.includes("PostToolUseFailure"), "the port nudge's events must be named");
  ok(paragraph.includes("pruneNudge"), "the silencing switch must be named");
  ok(/silences both/.test(paragraph), "the switch must be said to silence both nudges");
});

for (const [level, description] of [
  ["low", "quick mechanical work"],
  ["medium", "balanced reasoning"],
  ["high", "cross-file invariants"],
  ["xhigh", "hard cases between high and max"],
  ["max", "depth-bound reasoning"],
]) {
  test(`manifest effort describes ${level}`, () => {
    const fields = source("skills/swarm/manifest-fields.md");
    ok(fields.includes(`**${level}** — ${description}`), `Effort must describe ${level} as ${description}`);
  });
}

test("SKILL.md's leaf-prompt block names the standalone-sleep block and the until-loop wait", () => {
  const text = skill();
  const start = text.indexOf("### Three lines every Bash-running leaf's prompt carries");
  ok(start > -1, "SKILL.md must keep the leaf-prompt block heading");
  const block = text.slice(start).split(/\n## /)[0];
  ok(/standalone `?sleep/.test(block), `the leaf-prompt block must name the harness's standalone-sleep block; got: ${block}`);
  ok(block.includes("until <check>; do sleep 2; done"), "the leaf-prompt block must give the until-loop wait form");
});

// commands.md routes `migrate-home` to this page. It is the destructive cutover command:
// an operator sent there by a refusal must find the lease, the refusals and the WSL half.
test("the results page documents the migrate-home command commands.md routes there", () => {
  const page = readFileSync(join(swarmDir, "docs", "results-and-recovery.md"), "utf8");
  ok(page.includes("swarm migrate-home"), "results-and-recovery.md must name migrate-home");
  ok(page.includes(".migrate.lock"), "the page must name the lease");
  ok(/local-only/.test(page), "the page must describe the shipped local-only config");
});
