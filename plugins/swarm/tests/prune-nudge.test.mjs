// The prune reminder is one line about THIS session's runs, and the list it points at
// lives in `swarm status --mine`'s output where the terminal collapses it. Every row
// below is literal: the reason string, the listing lines, the marker's contents.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectRunsHoldingWorktrees, decidePruneNudge, formatMineStatus, writePruneMarker } from "../src/prune-nudge.mjs";
import { realRepoToplevel } from "../src/manifest-leaf-guard.mjs";
import { runsKeyFor, enginePath } from "../src/config.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";

const SESSION = "sess-A";
const OTHER = "sess-B";
const CLI = enginePath();

// A real git repo, because the hook resolves the Stop payload's cwd through
// `git worktree list`. Runs are filed under whatever toplevel git reports, so the
// fixture asks the same function rather than guessing the path's spelling.
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "prune-nudge-"));
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo, windowsHide: true });
  const toplevel = realRepoToplevel(repo) || repo;
  const root = join(home, "runs", runsKeyFor(toplevel));
  const tree = (name) => {
    const p = join(home, name);
    mkdirSync(p, { recursive: true });
    return p;
  };
  const run = (name, { kept = [], live = false, launcher } = {}) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const t = Date.now() - 60_000;
    writeFileSync(join(dir, "run.log"), JSON.stringify({ ts: t, event: "run-start", ...(launcher === undefined ? {} : { launcher }), tasks: [] }) + "\n");
    if (!live) {
      writeFileSync(join(dir, "summary.json"), JSON.stringify({
        started: new Date(t).toISOString(),
        finished: new Date(t + 1).toISOString(),
        tasks: [],
        worktreesKept: kept.map((p) => ({ name: "w", branch: "b", path: p })),
      }));
    }
    return dir;
  };
  return { home, repo, toplevel, run, tree, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

// The footer both the hook's command and `formatMineStatus` carry: the precondition
// that makes an irreversible `prune` safe, and the house rule that it is not a question.
const FOOTER = "Take what you still need, then prune each run once its work has landed or been taken — do not ask the operator; `prune` deletes a run's worktrees and branches, never its results.";
const reason1 = `1 worktree from runs in this session — run \`node ${CLI} status --mine\`, take what you still need, then prune each run once its work has landed or been taken — do not ask the operator.`;

test("a finished run another session launched is counted, never listed", () => {
  const f = fixture();
  try {
    const tree = f.tree("tree");
    const mine = f.run("mine", { kept: [tree], launcher: SESSION });
    f.run("theirs", { kept: [tree], launcher: OTHER });
    // No launcher at all: nobody's run, so nobody is nudged about it.
    f.run("orphan", { kept: [tree] });
    f.run("mine-empty", { kept: [join(f.home, "gone")], launcher: SESSION });
    const { mine: myRuns, others } = projectRunsHoldingWorktrees({ home: f.home, toplevel: f.toplevel, sessionId: SESSION });
    deepEqual(myRuns, [{ dir: mine, kept: 1 }]);
    equal(others, 1);
  } finally { f.cleanup(); }
});

test("the block reason is exactly one line: this session's worktree count, (and N others) only when N > 0, and the engine's status --mine", () => {
  const reason = decidePruneNudge({ mine: [{ dir: "A", kept: 3 }], others: 9 }).reason;
  equal(reason, `3 worktrees from runs in this session (and 9 others) — run \`node ${CLI} status --mine\`, take what you still need, then prune each run once its work has landed or been taken — do not ask the operator.`);
  equal(reason.includes("\n"), false, "one line, whatever the run count");
  equal(decidePruneNudge({ mine: [{ dir: "A", kept: 1 }], others: 0 }).reason, reason1);
  equal(decidePruneNudge({ mine: [{ dir: "A", kept: 2 }], others: 1 }).reason,
    `2 worktrees from runs in this session (and 1 other) — run \`node ${CLI} status --mine\`, take what you still need, then prune each run once its work has landed or been taken — do not ask the operator.`);
  equal(decidePruneNudge({ mine: [{ dir: "A", kept: 2 }, { dir: "B", kept: 1 }], others: 0 }).reason,
    `3 worktrees from runs in this session — run \`node ${CLI} status --mine\`, take what you still need, then prune each run once its work has landed or been taken — do not ask the operator.`);
  // Another session's trees are counted, never a reason to block on their own.
  equal(decidePruneNudge({ mine: [], others: 5 }).block, false);
  // Pruning a finished run is clean-up, not a question: a leaf or autonomous session is still never asked.
  equal(decidePruneNudge({ mine: [{ dir: "A", kept: 1 }], env: { SWARM_LEAF: "1" } }).block, false);
  equal(decidePruneNudge({ mine: [{ dir: "A", kept: 1 }], env: { CORRELATION_ID: "c" } }).block, false);
  // The operator can switch it off, like the sibling nudges.
  equal(decidePruneNudge({ mine: [{ dir: "A", kept: 1 }], config: { swarm: { pruneNudge: false } } }).block, false);
});

test("a resume by another session (a new launcher) is nudged once more", () => {
  const f = fixture();
  try {
    const dir = f.run("holding", { kept: [f.tree("tree")], launcher: OTHER });
    writePruneMarker(dir, OTHER);
    // The marker records the launcher it was written for. On the HOOK's path it silences
    // the owner it already told... and only there: the run is not this session's while it
    // is theirs, and the listing still names it for the session that owns it.
    equal(projectRunsHoldingWorktrees({ home: f.home, toplevel: f.toplevel, sessionId: OTHER, skipNudged: true }).mine.length, 0);
    deepEqual(projectRunsHoldingWorktrees({ home: f.home, toplevel: f.toplevel, sessionId: OTHER }).mine, [{ dir, kept: 1 }]);
    deepEqual(projectRunsHoldingWorktrees({ home: f.home, toplevel: f.toplevel, sessionId: SESSION }).mine, []);
    // Re-stamped by the resume: the last run-start wins, exactly as grade-nudge reads it.
    writeFileSync(join(dir, "run.log"), JSON.stringify({ ts: Date.now(), event: "run-start", launcher: SESSION, tasks: [] }) + "\n");
    deepEqual(projectRunsHoldingWorktrees({ home: f.home, toplevel: f.toplevel, sessionId: SESSION }).mine, [{ dir, kept: 1 }]);
  } finally { f.cleanup(); }
});

test("swarm status --mine lists only this session's finished runs holding trees, each with its prune command", async () => {
  const f = fixture();
  try {
    const tree = f.tree("tree");
    const a = f.run("alpha", { kept: [tree, tree], launcher: SESSION });
    const b = f.run("beta", { kept: [tree], launcher: SESSION });
    const theirs = f.run("theirs", { kept: [tree], launcher: OTHER });
    const r = await runCliInProcess(["status", "--mine"], { cwd: f.repo, env: { SWARM_HOME: f.home, CODEX_SESSION_ID: SESSION, CLAUDE_CODE_SESSION_ID: SESSION } });
    equal(r.status, 0, r.stderr);
    equal(r.stdout, [
      "swarm status --mine: 2 finished runs this session dispatched hold 3 kept worktrees.",
      `  node ${CLI} prune ${a} --dry-run   (2 trees)`,
      `  node ${CLI} prune ${b} --dry-run   (1 tree)`,
      "Other sessions' runs hold 1 more (not this session's to prune).",
      FOOTER,
      "",
    ].join("\n"));
    equal(r.stdout.includes(theirs), false, "another session's run is never listed");
  } finally { f.cleanup(); }
});

test("swarm status --mine outside a session exits 1 and lists nothing", async () => {
  const f = fixture();
  try {
    f.run("holding", { kept: [f.tree("tree")], launcher: SESSION });
    // Both emptied, not omitted: runCli spreads process.env, and the suite may itself
    // be running inside a session whose id would leak into the child.
    const r = await runCliInProcess(["status", "--mine"], { cwd: f.repo, env: { SWARM_HOME: f.home, CODEX_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "" } });
    equal(r.status, 1);
    equal(r.stdout, "");
    ok(r.stderr.includes("CODEX_SESSION_ID"), r.stderr);
  } finally { f.cleanup(); }
});

test("swarm status --mine outside a git repo names the cwd and exits 1", async () => {
  const f = fixture();
  const outside = mkdtempSync(join(tmpdir(), "prune-nudge-outside-"));
  try {
    // A run exists, but no repo to file it under: without an error this would read as
    // an all-clear rather than as "asked from the wrong place".
    f.run("holding", { kept: [f.tree("tree")], launcher: SESSION });
    const r = await runCliInProcess(["status", "--mine"], { cwd: outside, env: { SWARM_HOME: f.home, CODEX_SESSION_ID: SESSION, CLAUDE_CODE_SESSION_ID: SESSION } });
    equal(r.status, 1);
    equal(r.stdout, "");
    ok(r.stderr.includes(outside), r.stderr);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    f.cleanup();
  }
});

test("swarm status --mine names no run once the session has nothing left holding trees", async () => {
  const f = fixture();
  try {
    f.run("cleaned", { kept: [join(f.home, "gone")], launcher: SESSION });
    const r = await runCliInProcess(["status", "--mine"], { cwd: f.repo, env: { SWARM_HOME: f.home, CODEX_SESSION_ID: SESSION, CLAUDE_CODE_SESSION_ID: SESSION } });
    equal(r.status, 0, r.stderr);
    equal(r.stdout, "swarm status --mine: no finished run this session dispatched is holding kept worktrees.\n");
  } finally { f.cleanup(); }
});

test("the mine listing is built from the same runs the hook decides on", () => {
  deepEqual(formatMineStatus({ mine: [], others: 0 }), ["swarm status --mine: no finished run this session dispatched is holding kept worktrees."]);
  deepEqual(formatMineStatus({ mine: [{ dir: "A", kept: 1 }], others: 0 }), [
    "swarm status --mine: 1 finished run this session dispatched holds 1 kept worktree.",
    `  node ${CLI} prune A --dry-run   (1 tree)`,
    FOOTER,
  ]);
});