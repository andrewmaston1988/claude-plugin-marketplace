// Direct A/B byte-equality tests comparing the Rust native `swarm statusline render`
// against the JS `scripts/swarm.mjs statusline render` over four fixture worlds
// plus failure/degraded cases.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { touchHeartbeat, heartbeatPath } from "../src/results.mjs";
import { rustBinary, PLUGIN_ROOT } from "./helpers/rust-bin.mjs";

const JS_CLI = join(PLUGIN_ROOT, "scripts", "swarm.mjs");
const NOW = 1_750_000_000_000;

function runBoth(home, session, args = ["statusline", "render", "--state-dir", home]) {
  const env = { ...process.env, SWARM_HOME: home, SWARM_STATUSLINE_NOW_MS: String(NOW) };
  const input = session == null ? "" : JSON.stringify(session);
  const js = spawnSync(process.execPath, [JS_CLI, ...args], {
    encoding: "utf8",
    input,
    env,
    windowsHide: true,
  });
  const rust = spawnSync(rustBinary(), args, {
    encoding: "utf8",
    input,
    env,
    windowsHide: true,
  });
  return { js, rust };
}

function writeRun(rd, { lines, finished = false, heartbeat = true }) {
  mkdirSync(rd, { recursive: true });
  writeFileSync(join(rd, "run.log"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  const t = NOW / 1000;
  utimesSync(join(rd, "run.log"), t, t);
  if (finished) {
    writeFileSync(join(rd, "summary.json"), JSON.stringify({ finished: new Date(NOW).toISOString() }));
    utimesSync(join(rd, "summary.json"), t + 1, t + 1);
  } else if (heartbeat) {
    touchHeartbeat(rd, new Date(NOW).toISOString(), 1);
    utimesSync(heartbeatPath(rd), t, t);
  }
}

test("statusline A/B: single live run, quiet leaf, multi-run across output/ and runs/, and failure worlds match byte-for-byte", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-sl-ab-"));
  try {
    // World 1: single live run under output/ (no legacy runs/ dir) with cacheRead excluded
    const w1 = join(root, "w1");
    writeRun(join(w1, "output", "C--code-x", "sweep-1"), {
      lines: [
        { ts: new Date(NOW - 60_000).toISOString(), event: "run-start", pid: 1, launcher: "sess-1", tasks: [{ id: "a", provider: "ollama", model: "glm-5.2:cloud" }, { id: "b", provider: "ollama", model: "minimax-m3:cloud" }] },
        { ts: new Date(NOW - 30_000).toISOString(), id: "a", state: "ok", tokens: { input: 900, output: 100, cacheCreation: 0, cacheRead: 5000 } },
        { ts: new Date(NOW).toISOString(), id: "b", state: "running", tokens: { input: 1000, output: 500, cacheCreation: 0, cacheRead: 0 } },
      ],
    });
    for (const sess of [{ session_id: "sess-1" }, { session_id: "other-session" }, {}]) {
      const { js, rust } = runBoth(w1, sess);
      assert.equal(rust.status, 0);
      assert.equal(js.status, 0);
      assert.equal(rust.stdout, js.stdout, `world 1 mismatch for ${JSON.stringify(sess)}`);
    }

    // World 2: quiet running leaf (>5m) + failed leaf + finished run hidden
    const w2 = join(root, "w2");
    writeRun(join(w2, "runs", "C--code-x", "scenario-audit-impl-1"), {
      lines: [
        { ts: new Date(NOW - 600_000).toISOString(), event: "run-start", pid: 1, launcher: "sess-2", tasks: [{ id: "a", model: "claude/sonnet" }, { id: "b", model: "codex/gpt-6-luna" }, { id: "c", model: "codex/gpt-6.2-sol" }] },
        { ts: new Date(NOW - 500_000).toISOString(), id: "a", state: "failed", tokens: { input: 200, output: 50 } },
        { ts: new Date(NOW - 420_000).toISOString(), id: "b", state: "running", tokens: { input: 120_000, output: 4_000 } },
        { ts: new Date(NOW - 400_000).toISOString(), id: "c", state: "running", tokens: { input: 10_000, output: 500 } },
      ],
    });
    writeRun(join(w2, "runs", "C--code-x", "done-1"), {
      finished: true,
      lines: [
        { ts: new Date(NOW - 60_000).toISOString(), event: "run-start", pid: 1, launcher: "sess-2", tasks: [{ id: "a", model: "claude/haiku" }] },
        { ts: new Date(NOW - 30_000).toISOString(), id: "a", state: "ok" },
      ],
    });
    {
      const { js, rust } = runBoth(w2, { session_id: "sess-2" });
      assert.equal(rust.status, 0);
      assert.equal(rust.stdout, js.stdout, "world 2 mismatch");
      assert.match(rust.stdout, /7m/, "quiet minutes present");
    }

    // World 3: multiple live runs across both output/ and legacy runs/ (UTF-16 sort order)
    const w3 = join(root, "w3");
    writeRun(join(w3, "output", "C--code-p", "beta-1"), {
      lines: [
        { ts: new Date(NOW - 20_000).toISOString(), event: "run-start", pid: 1, launcher: "sess-3", tasks: [{ id: "x", model: "ollama/glm-5.2:cloud" }] },
        { ts: new Date(NOW - 10_000).toISOString(), id: "x", state: "running", tokens: { input: 1_500_000, output: 200_000 } },
      ],
    });
    writeRun(join(w3, "runs", "C--code-p", "alpha-1"), {
      lines: [
        { ts: new Date(NOW - 20_000).toISOString(), event: "run-start", pid: 1, launcher: "sess-3", tasks: [{ id: "y", model: "claude/opus" }] },
        { ts: new Date(NOW - 10_000).toISOString(), id: "y", state: "ok", tokens: { input: 500, output: 200 } },
      ],
    });
    {
      const { js, rust } = runBoth(w3, { session_id: "sess-3" });
      assert.equal(rust.status, 0);
      assert.equal(rust.stdout, js.stdout, "world 3 mismatch");
    }

    // World 4: failure / degraded rows — missing home, corrupt/torn run.log, bad stdin JSON
    const missing = join(root, "does-not-exist");
    {
      const { js, rust } = runBoth(missing, { session_id: "sess-4" });
      assert.equal(rust.status, 0);
      assert.equal(rust.stdout, "\n");
      assert.equal(rust.stdout, js.stdout, "missing home mismatch");
    }
    const w4 = join(root, "w4");
    writeRun(join(w4, "output", "C--code-p", "torn-1"), {
      lines: [
        { ts: new Date(NOW - 20_000).toISOString(), event: "run-start", pid: 1, launcher: "sess-4", tasks: [{ id: "a", model: "claude/haiku" }] },
        "{not valid json at all",
        { ts: new Date(NOW - 5_000).toISOString(), id: "a", state: "running", tokens: { input: 300, output: 50 } },
      ],
    });
    {
      const { js, rust } = runBoth(w4, { session_id: "sess-4" });
      assert.equal(rust.status, 0);
      assert.equal(rust.stdout, js.stdout, "torn run.log mismatch");
    }

    // Usage row: `swarm statusline` (missing subcommand) exits 1 with matching usage
    {
      const { js, rust } = runBoth(w4, null, ["statusline"]);
      assert.equal(rust.status, 1);
      assert.equal(js.status, 1);
      assert.equal(rust.stderr, js.stderr, "statusline usage mismatch");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
