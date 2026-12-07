// Shared fixtures for the grade CLI tests: a finished run on disk, a store, and graded batches.
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export function tmp() {
  return mkdtempSync(join(tmpdir(), "swarm-grade-cli-"));
}

// A finished run on disk: two :cloud leaves and one Claude leaf — all three
// gradeable since grade-claude-tiers.
export function fakeRun(dir) {
  const run = join(dir, "run-1");
  mkdirSync(join(run, "results"), { recursive: true });
  const write = (id, obj) => writeFileSync(join(run, "results", `${id}.json`), JSON.stringify(obj, null, 2));
  write("icons", { id: "icons", provider: "ollama", model: "glm-5.2:cloud", ok: true, exit: 0, durationMs: 41000, numTurns: 6, output: "…" });
  write("pack", { id: "pack", provider: "ollama", model: "kimi-k2.7-code:cloud", ok: true, exit: 0, durationMs: 90000, numTurns: 12, output: "…" });
  write("verdict", { id: "verdict", provider: "claude", model: "claude-sonnet-5", ok: true, exit: 0, durationMs: 5000, output: "…" });
  writeManifest(run, ["icons", "pack", "verdict"]);
  return run;
}

// grade --init lists only leaves the run's manifest names, so a fixture adding results names them too.
export function writeManifest(run, ids) {
  writeFileSync(join(run, "manifest.json"), JSON.stringify({ tasks: ids.map((id) => ({ id, effort: null })) }));
}

// A store already carrying rows, so "in use" means something before the batch.
export function writeStore(home, rows) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "model-scores.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

export const storedRows = (home) => readFileSync(join(home, "model-scores.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

// One fully graded row per leaf, so appendRows' unrelated rules stay quiet.
export function graded(leaf, extra) {
  return { leaf, outcome: "completed", note: "", grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8 }, ...extra };
}

export function writeBatch(path, run, rows) {
  writeFileSync(path, JSON.stringify({ resultsDir: run, session: "abc123", rows }));
}
