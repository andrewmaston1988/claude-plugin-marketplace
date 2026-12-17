// The two `swarm run` call sites the migration changes: the estimate corpus reads both
// results roots, and grading derives ONE explicit home for the store and both
// candidate-side helpers. This pins the call shape cmd-run.mjs must make — a dropped
// argument keys a custom home's `output/` run differently from the store and silently
// prompts an already-graded run again.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { match, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../src/cmd-run.mjs", import.meta.url), "utf8");

test("cmd-run: the estimate corpus is loaded through readRoots, never the legacy runs root", () => {
  match(SRC, /import\s*\{[^}]*\breadRoots\b[^}]*\}\s*from\s*"\.\/worktree\.mjs"/,
    "readRoots must come from worktree.mjs, the one place both results roots are decided");
  match(SRC, /loadCorpus\(\s*readRoots\(\s*swarmHome\(\)\s*\)\s*\)/,
    "loadCorpus must receive the union of both roots");
  ok(!/loadCorpus\(\s*join\(\s*swarmHome\(\s*\)\s*,\s*["']runs["']\s*\)\s*\)/.test(SRC),
    "history under output/ would be invisible to an estimate pinned at <home>/runs");
});

test("cmd-run: grading derives one home and passes it to the store, gradedRunKeys and runGradeable", () => {
  match(SRC, /const\s+home\s*=\s*swarmHome\(\s*\)/,
    "the dispatch home must be one explicit value, not re-derived per call");
  match(SRC, /scoresPath\(\s*\{\s*\.\.\.process\.env,\s*SWARM_HOME:\s*home\s*\}\s*\)/,
    "the store must be selected under the same home used for the candidate keys");
  match(SRC, /gradedRunKeys\(\s*readRows\(\s*scoresPath\([^)]*\)\s*\)\s*,\s*\{\s*home\s*\}\s*\)/s,
    "gradedRunKeys must take { home } so stored output/ rows fold through that home");
  match(SRC, /runGradeable\(\s*plan\.resultsDir\s*,\s*\{[^}]*\bhome\b[^}]*\}\s*\)/s,
    "runGradeable must take the same { home } as the store side");
});
