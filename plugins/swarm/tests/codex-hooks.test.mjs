// Codex runs swarm's hooks with Claude-shaped payloads (session_id, tool_name "Bash",
// tool_input.command) plus turn_id and model — probed live. These
// rows pin the three places the hosts differ, and the prune reminder both hosts share.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launcherSession } from "../src/scheduler.mjs";
import { decidePruneNudge } from "../src/prune-nudge.mjs";
import { renderStatus } from "../src/results.mjs";
import { enginePath, runsKeyFor } from "../src/config.mjs";

test("every reminder names the one engine path", () => {
  const cli = enginePath();
  ok(cli.endsWith(join("scripts", "swarm.mjs")) && existsSync(cli), cli);
  // The prune reason hands the reader a command, spelled the way grade-nudge spells
  // its own — a bare `swarm status --mine` is not runnable from a hook's line.
  const reason = decidePruneNudge({ mine: [{ dir: "A", kept: 1 }] }).reason;
  ok(reason.includes(`node ${cli} status --mine`), reason);
});

test("the launcher stamp prefers CODEX_SESSION_ID, which a Codex under Claude also inherits CLAUDE_CODE_SESSION_ID beside", () => {
  equal(launcherSession({ CODEX_SESSION_ID: "codex", CLAUDE_CODE_SESSION_ID: "claude" }), "codex");
  equal(launcherSession({ CLAUDE_CODE_SESSION_ID: "claude" }), "claude");
  equal(launcherSession({}), null);
});

// A run dir under <home>/runs/<encoded toplevel>/ — finished unless live or resumed, keeping the given trees.
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "codex-hooks-"));
  const toplevel = "C:/code/repo";
  const root = join(home, "runs", runsKeyFor(toplevel));
  const run = (name, { kept = [], live = false, resumed = false } = {}) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const t = Date.now() - 60_000;
    writeFileSync(join(dir, "run.log"), JSON.stringify({ ts: t, event: "run-start", tasks: [] }) + "\n");
    // A terminal summary written after run.log is what runLiveness reads as finished.
    if (!live) writeFileSync(join(dir, "summary.json"), JSON.stringify({ started: new Date(t).toISOString(), finished: new Date(t + 1).toISOString(), tasks: [], worktreesKept: kept.map((p) => ({ name: "w", branch: "b", path: p })) }));
    // A resume appends a later run-start: the old summary no longer describes a finished run.
    if (resumed) {
      appendFileSync(join(dir, "run.log"), JSON.stringify({ ts: new Date(t + 30_000).toISOString(), event: "run-start" }) + "\n");
      utimesSync(join(dir, "summary.json"), new Date(t), new Date(t));
    }
    return dir;
  };
  return { home, toplevel, run, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("swarm status on a finished run prints its kept trees and the prune command", () => {
  const f = fixture();
  try {
    const tree = join(f.home, "tree");
    mkdirSync(tree);
    const dir = f.run("holding", { kept: [tree] });
    const out = renderStatus(dir);
    ok(out.includes("worktrees kept:") && out.includes(`prune ${dir}`), out);
    ok(!renderStatus(f.run("kept-none")).includes("prune"), "a run keeping nothing names no prune");
    ok(!renderStatus(f.run("resumed", { kept: [tree], resumed: true })).includes("prune"), "a resumed run is live, not prunable");
  } finally { f.cleanup(); }
});

test("the runs key is one rule, shared by the run filer and the prune scan", () => {
  equal(runsKeyFor("C:/code/repo"), "C--code-repo");
  equal(runsKeyFor(String.raw`C:\code\repo`), "C--code-repo");
});
