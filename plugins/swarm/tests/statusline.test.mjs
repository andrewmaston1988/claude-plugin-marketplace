import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync, utimesSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { touchHeartbeat, heartbeatPath } from "../src/results.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";

// ---- the fleet bar (swarm-statusline.mjs): session-scoped live runs ----
import { render as renderFleet, liveRuns } from "./helpers/statusline-impl.mjs";

// `a` finishes ok, `b` is still running as of `quietMs` ago — state and ts are
// explicit on every event, since liveRuns now derives everything from run.log,
// not from results/ file presence.
function fleetHome({ now, quietMs = 0, finished = false, launcher = "sess-1", root = "runs" }) {
  const home = mkdtempSync(join(tmpdir(), "swarm-fleet-"));
  const rd = join(home, root, "C--code-x", "sweep-1");
  mkdirSync(rd, { recursive: true });
  const startTs = new Date(now - quietMs - 60_000).toISOString();
  const aTs = new Date(now - quietMs - 30_000).toISOString();
  const bTs = new Date(now - quietMs).toISOString();
  writeFileSync(join(rd, "run.log"), [
    JSON.stringify({ ts: startTs, event: "run-start", pid: 1, launcher, tasks: [{ id: "a", provider: "ollama", model: "glm-5.2:cloud" }, { id: "b", provider: "ollama", model: "minimax-m3:cloud" }] }),
    JSON.stringify({ ts: aTs, id: "a", state: "ok", tokens: { input: 900, output: 100, cacheCreation: 0, cacheRead: 5000 } }),
    JSON.stringify({ ts: bTs, id: "b", state: "running", tokens: { input: 1000, output: 500, cacheCreation: 0, cacheRead: 0 } }),
  ].join("\n") + "\n");
  const logT = now / 1000;
  utimesSync(join(rd, "run.log"), logT, logT);
  if (finished) {
    writeFileSync(join(rd, "summary.json"), JSON.stringify({ finished: new Date(now).toISOString() }));
    utimesSync(join(rd, "summary.json"), logT + 1, logT + 1);
  } else {
    touchHeartbeat(rd, new Date(now).toISOString(), 1);
    utimesSync(heartbeatPath(rd), logT, logT);
  }
  return home;
}

test("fleet bar: shows this session's live run — done/total, live symbol, the running leaf's model, work tokens (cache reads excluded)", () => {
  const now = Date.now();
  const home = fleetHome({ now });
  try {
    const line = renderFleet({ home, now, session: { session_id: "sess-1" } }).replace(/[[0-9;]*m/g, "");
    assert.match(line, /swarm/);
    assert.match(line, /sweep 1\/2 ◐/, line);
    assert.match(line, /minimax-m3/, "the model on the running leaf");
    assert.match(line, /2\.5k/, "900+100+1000+500, cacheRead excluded"); // 7.5k until 2026-09-29, when cache reads left the headline
    assert.equal(renderFleet({ home, now, session: { session_id: "someone-else" } }), "", "another session's run is not ours");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("fleet bar: a run under output/ paints when the legacy runs/ root does not exist", () => {
  const now = Date.now();
  const home = fleetHome({ now, root: "output" });
  try {
    assert.ok(!existsSync(join(home, "runs")), "the pre-upgrade root is absent");
    const line = renderFleet({ home, now, session: { session_id: "sess-1" } }).replace(/[[0-9;]*m/g, "");
    assert.match(line, /sweep 1\/2 ◐/, line);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installed shim: paints a run under output/ when the legacy runs/ root is absent", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-statusline-install-"));
  try {
    const r = await runCliInProcess(["statusline", "install"], { cwd: home, env: { SWARM_HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    const isRust = Boolean(process.env.SWARM_CLI_BIN);
    const shim = join(home, isRust ? (process.platform === "win32" ? "statusline.exe" : "statusline") : "statusline.mjs");
    // A fake registry whose installPath is THIS working tree — the shipped statusline
    // source, not a stand-in.
    const registry = join(home, "installed_plugins.json");
    writeFileSync(registry, JSON.stringify({ plugins: { "swarm@andrewmaston1988-claude-plugins": [{ scope: "user", installPath: join(import.meta.dirname, ".."), lastUpdated: "2026-09-05T00:00:00Z" }] } }));
    const now = Date.now();
    const rd = join(home, "output", "C--code-x", "sweep-1");
    mkdirSync(rd, { recursive: true });
    const ts = new Date(now - 60_000).toISOString();
    writeFileSync(join(rd, "run.log"), [
      JSON.stringify({ ts, event: "run-start", pid: 1, launcher: "sess-1", tasks: [{ id: "a", provider: "ollama", model: "glm-5.2:cloud" }, { id: "b", provider: "ollama", model: "minimax-m3:cloud" }] }),
      JSON.stringify({ ts: new Date(now - 30_000).toISOString(), id: "a", state: "ok", tokens: { input: 10, output: 1, cacheCreation: 0, cacheRead: 0 } }),
      JSON.stringify({ ts: new Date(now).toISOString(), id: "b", state: "running", tokens: { input: 10, output: 1, cacheCreation: 0, cacheRead: 0 } }),
    ].join("\n") + "\n");
    utimesSync(join(rd, "run.log"), now / 1000, now / 1000);
    touchHeartbeat(rd, new Date(now).toISOString(), 1);
    utimesSync(heartbeatPath(rd), now / 1000, now / 1000);
    assert.equal(existsSync(join(home, "runs")), false, "the pre-upgrade root does not exist");
    const out = isRust
      ? spawnSync(shim, ["statusline", "render", "--state-dir", home], {
          encoding: "utf8", input: JSON.stringify({ session_id: "sess-1" }),
          env: { ...process.env, SWARM_HOME: home },
          windowsHide: true,
        })
      : spawnSync(process.execPath, [shim], {
          encoding: "utf8", input: JSON.stringify({ session_id: "sess-1" }),
          env: { ...process.env, SWARM_HOME: home, SWARM_PLUGIN_REGISTRY: registry },
        });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout.replace(/\x1B\[[0-9;]*m/g, ""), /sweep 1\/2 ◐/, out.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("fleet bar: a quiet leaf is flagged in minutes; a finished run is not shown", () => {
  const now = Date.now();
  const quiet = fleetHome({ now, quietMs: 6 * 60_000 });
  const done = fleetHome({ now, finished: true });
  try {
    assert.match(renderFleet({ home: quiet, now, session: { session_id: "sess-1" } }).replace(/[[0-9;]*m/g, ""), /⚠ sweep b quiet 6m/);
    assert.equal(renderFleet({ home: done, now, session: { session_id: "sess-1" } }), "");
  } finally {
    rmSync(quiet, { recursive: true, force: true });
    rmSync(done, { recursive: true, force: true });
  }
});

// A leaf whose result `.log` outlives it — blocked, or a dead engine — must not read
// as running from file presence alone; state comes from run.log now (F1/F2).
function blockedOrRunningHome({ now, state }) {
  const home = mkdtempSync(join(tmpdir(), "swarm-fleet-f12-"));
  const rd = join(home, "runs", "C--code-x", "region-wide");
  mkdirSync(join(rd, "results"), { recursive: true });
  const startTs = new Date(now - 60 * 60_000).toISOString();
  const leafTs = new Date(now - 53 * 60_000).toISOString();
  writeFileSync(join(rd, "run.log"), [
    JSON.stringify({ ts: startTs, event: "run-start", pid: 1, launcher: "sess-1", tasks: [{ id: "sites", model: "m" }] }),
    JSON.stringify({ ts: leafTs, id: "sites", state }),
  ].join("\n") + "\n");
  writeFileSync(join(rd, "results", "sites.log"), "stale");
  const logT = now / 1000;
  utimesSync(join(rd, "run.log"), logT, logT);
  touchHeartbeat(rd, new Date(now).toISOString(), 1);
  utimesSync(heartbeatPath(rd), logT, logT);
  return home;
}

test("fleet bar: a blocked leaf with a stale results/.log is not reported running or quiet (F1)", () => {
  const now = Date.now();
  const home = blockedOrRunningHome({ now, state: "blocked" });
  try {
    const runs = liveRuns({ home, now, session: { session_id: "sess-1" } });
    const run = runs.find((r) => r.run === "region-wide");
    assert.ok(!run.running.includes("sites"), "blocked leaf must not read as running");
    assert.ok(!/quiet/.test(renderFleet({ home, now, session: { session_id: "sess-1" } })), "no quiet warning for a leaf that stopped running");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("fleet bar: a genuinely running leaf is still reported with its quiet age (F2)", () => {
  const now = Date.now();
  const home = blockedOrRunningHome({ now, state: "running" });
  try {
    const runs = liveRuns({ home, now, session: { session_id: "sess-1" } });
    const run = runs.find((r) => r.run === "region-wide");
    assert.ok(run.running.includes("sites"));
    assert.ok(run.quiet >= 52 * 60_000 && run.quiet <= 54 * 60_000, `quiet ${run.quiet}ms should be ~53min`);
    assert.match(renderFleet({ home, now, session: { session_id: "sess-1" } }), /quiet/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("fleet bar: a superseded-summary run is still live on the bar (F3)", () => {
  const now = Date.now();
  const home = mkdtempSync(join(tmpdir(), "swarm-fleet-f3-"));
  const rd = join(home, "runs", "C--code-x", "region-lanes-1");
  mkdirSync(rd, { recursive: true });
  try {
    const t0 = new Date(now - 10 * 60_000);
    writeFileSync(join(rd, "run.log"), JSON.stringify({ ts: t0.toISOString(), event: "run-start", pid: 999999, launcher: "sess-1", tasks: [{ id: "x", model: "m" }] }) + "\n");
    utimesSync(join(rd, "run.log"), t0.getTime() / 1000, t0.getTime() / 1000);
    // summary written by the engine that died right after — mtime just after t0
    const summaryT = t0.getTime() / 1000 + 1;
    writeFileSync(join(rd, "summary.json"), JSON.stringify({ finished: new Date(t0.getTime() + 500).toISOString() }));
    utimesSync(join(rd, "summary.json"), summaryT, summaryT);
    // a resume 30s past the summary's mtime — the live engine, this test's own pid
    const t1 = new Date(summaryT * 1000 + 30_000);
    const start2 = JSON.stringify({ ts: t1.toISOString(), event: "run-start", pid: process.pid, launcher: "sess-1", tasks: [{ id: "x", model: "m" }] });
    writeFileSync(join(rd, "run.log"), readFileSync(join(rd, "run.log"), "utf8") + start2 + "\n");
    utimesSync(join(rd, "run.log"), now / 1000, now / 1000); // fresh — past the summary, defeats the gate
    // the resumed engine (this test's own pid) is still ticking
    touchHeartbeat(rd, new Date(now).toISOString(), process.pid);
    utimesSync(heartbeatPath(rd), now / 1000, now / 1000);

    const runs = liveRuns({ home, now, session: { session_id: "sess-1" } });
    assert.ok(runs.find((r) => r.run === "region-lanes-1"), "the resumed run must still be reported live");
    const line = renderFleet({ home, now, session: { session_id: "sess-1" } });
    assert.notEqual(line, "", "the bar must not go blank while the resumed engine is alive");
    assert.match(line, /region-lanes-1|lanes/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("fleet bar: counts come from run.log state, not results/ file presence (F4)", () => {
  const now = Date.now();
  const home = mkdtempSync(join(tmpdir(), "swarm-fleet-f4-"));
  const rd = join(home, "runs", "C--code-x", "mixed-1");
  mkdirSync(join(rd, "results"), { recursive: true });
  try {
    const ts = (n) => new Date(now - n * 1000).toISOString();
    writeFileSync(join(rd, "run.log"), [
      JSON.stringify({ ts: ts(60), event: "run-start", pid: 1, launcher: "sess-1", tasks: [{ id: "a", model: "m" }, { id: "b", model: "m" }, { id: "c", model: "m" }, { id: "d", model: "m" }, { id: "e", model: "m" }] }),
      JSON.stringify({ ts: ts(50), id: "a", state: "ok" }),
      JSON.stringify({ ts: ts(40), id: "b", state: "skipped" }),
      JSON.stringify({ ts: ts(30), id: "c", state: "failed" }),
      JSON.stringify({ ts: ts(20), id: "d", state: "blocked" }),
      JSON.stringify({ ts: ts(10), id: "e", state: "running" }),
    ].join("\n") + "\n");
    // results/ deliberately disagrees: a .json for the BLOCKED leaf, none for the ok
    // one, and a stray .json for an id the roster never mentions.
    writeFileSync(join(rd, "results", "d.json"), JSON.stringify({ id: "d", ok: false }));
    writeFileSync(join(rd, "results", "zzz.json"), JSON.stringify({ id: "zzz", ok: true }));
    utimesSync(join(rd, "run.log"), now / 1000, now / 1000);
    touchHeartbeat(rd, new Date(now).toISOString(), 1);
    utimesSync(heartbeatPath(rd), now / 1000, now / 1000);

    const run = liveRuns({ home, now, session: { session_id: "sess-1" } }).find((r) => r.run === "mixed-1");
    assert.equal(run.ok, 2, "ok + skipped");
    assert.equal(run.failed, 2, "failed + blocked");
    assert.equal(run.total, 5, "roster length; the stray zzz.json contributes nothing");
    assert.ok(run.running.includes("e"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// GUARD, not a RED case: exercises the pre-existing mine()/launcher filter, which
// this change does not touch. Pinned because the rewrite happens around it.
test("fleet bar: no live run of this session renders an empty string, not idle (F5)", () => {
  const now = Date.now();
  const home = fleetHome({ now });
  try {
    assert.equal(renderFleet({ home, now, session: { session_id: "not-this-session" } }), "");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ---- row 10 of swarm-grading-nudge-test-plan: the stamp's producer side ------
// The fixtures above hand-write run.log; this row runs the REAL scheduler with
// CLAUDE_CODE_SESSION_ID set and reads the tree back through the fleet bar. The
// session payload deliberately carries no cwd, so an unstamped run has no
// launcher-match and no cwd-match — only the scheduler's stamp can attribute it.
import { runPlan } from "../src/scheduler.mjs";
import { fakeSpawnFactory, makeIo } from "./helpers/fake-io.mjs";

const SCHED_CFG = {
  provider: { mode: "env", url: "http://127.0.0.1:1", authToken: "ollama", allowedRoots: [] },
  concurrency: 4,
  timeoutMs: 600000,
  resultInlineCap: 4000,
  worktreeBranchPrefix: "swarm/",
};

// Env must be held across the awaited runPlan — a sync finally would restore it
// before the async body reaches the run-start append (same race the scheduler
// suite's withSessionEnv guards).
async function withSessionEnv(id, fn) {
  const had = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = id;
  try { return await fn(); } finally {
    if (had === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = had;
  }
}

test("row 10: a run dispatched by the real scheduler is attributed to its session on the fleet bar", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-fleet-prod-"));
  const scratch = mkdtempSync(join(tmpdir(), "swarm-fleet-prod-src-"));
  try {
    const rd = join(home, "runs", "C--code-x", "prod-1");
    const p = {
      cwd: scratch, resultsDir: rd, concurrency: 4, goal: "",
      tasks: [{ id: "a", prompt: "do a", provider: "claude", model: "claude-haiku-4-5-20251001", allowedTools: "Read,Grep,Glob", cwd: tmpdir(), originalCwd: tmpdir(), timeoutMs: 5000, after: [] }],
    };
    await withSessionEnv("prod-sess", () => runPlan(p, SCHED_CFG, makeIo(fakeSpawnFactory(() => ({ output: "leaf done" })))));
    // A completed run is by definition not live — remove the terminal summary and
    // touch the heartbeat so the bar reads it. Liveness is simulated; the stamp
    // under test is what the real producer wrote, so the row stays deterministic.
    rmSync(join(rd, "summary.json"));
    const now = Date.now();
    touchHeartbeat(rd, new Date(now).toISOString(), process.pid);
    utimesSync(heartbeatPath(rd), now / 1000, now / 1000);

    const runs = liveRuns({ home, now, session: { session_id: "prod-sess" } });
    const mine = runs.find((r) => r.run === "prod-1");
    assert.ok(mine, "the walked run exists");
    assert.equal(mine.mine, true, "the run-start the real scheduler wrote attributes the run to the dispatching session");
    assert.notEqual(renderFleet({ home, now, session: { session_id: "prod-sess" } }), "");
    assert.equal(renderFleet({ home, now, session: { session_id: "other" } }), "", "a session that did not dispatch it sees nothing");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

// One run per directory, each with two live leaves on different models and
// different context depths — the fixture the model-label rules are read off.
function fleetRuns({ now, runs }) {
  const home = mkdtempSync(join(tmpdir(), "swarm-labels-"));
  for (const { name, leaves } of runs) {
    const rd = join(home, "runs", "C--code-x", name);
    mkdirSync(rd, { recursive: true });
    const ts = new Date(now - 60_000).toISOString();
    const lines = [JSON.stringify({
      ts, event: "run-start", pid: 1, launcher: "sess-1",
      tasks: leaves.map(({ id, model }) => ({ id, provider: "ollama", model })),
    })];
    for (const { id, input } of leaves) {
      lines.push(JSON.stringify({
        ts: new Date(now).toISOString(), id, state: "running",
        tokens: { input, output: 0, cacheCreation: 0, cacheRead: 0 },
      }));
    }
    writeFileSync(join(rd, "run.log"), lines.join("\n") + "\n");
    const t = now / 1000;
    utimesSync(join(rd, "run.log"), t, t);
    touchHeartbeat(rd, new Date(now).toISOString(), 1);
    utimesSync(heartbeatPath(rd), t, t);
  }
  return home;
}

const LEAVES = [{ id: "a", model: "glm-5.2:cloud", input: 400 }, { id: "b", model: "minimax-m3:cloud", input: 9000 }];

// Moved 2026-09-29 (swarm-token-headline-work): the bar counts running leaves, not distinct
// models — it used to list a lone run's models, so all-one-model seating never showed a count.
test("fleet bar: a lone run names its deepest-context model and counts the other running leaves", () => {
  const now = Date.now();
  const home = fleetRuns({ now, runs: [{ name: "solo-1", leaves: LEAVES }] });
  try {
    const line = renderFleet({ home, now, session: { session_id: "sess-1" } }).replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(line, /solo 0\/2 ◐ minimax-m3 \(\+1 more\)/, `deepest leaf's model plus the count: ${line}`);
    assert.doesNotMatch(line, /ollama|glm-5\.2/, `no provider prefix, no second model name: ${line}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("fleet bar: one running leaf shows its model alone", () => {
  const now = Date.now();
  const home = fleetRuns({ now, runs: [{ name: "solo-1", leaves: [LEAVES[0]] }] });
  try {
    const line = renderFleet({ home, now, session: { session_id: "sess-1" } }).replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(line, /solo 0\/1 ◐ glm-5\.2/, line);
    assert.doesNotMatch(line, /more\)/, `a lone leaf has nothing to count: ${line}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("fleet bar: with several runs each names its deepest-context model and counts the running leaves", () => {
  const now = Date.now();
  const home = fleetRuns({ now, runs: [
    { name: "one-1", leaves: LEAVES },
    // reversed depths: the same two models, but glm-5.2 is the fuller leaf here
    { name: "two-1", leaves: [{ id: "c", model: "glm-5.2:cloud", input: 9000 }, { id: "d", model: "minimax-m3:cloud", input: 400 }] },
    // one model on three leaves: distinct models would count 0 here, running leaves count 2
    { name: "three-1", leaves: [{ id: "e", model: "glm-5.2:cloud", input: 100 }, { id: "f", model: "glm-5.2:cloud", input: 300 }, { id: "g", model: "glm-5.2:cloud", input: 200 }] },
  ] });
  try {
    const line = renderFleet({ home, now, session: { session_id: "sess-1" } }).replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(line, /one 0\/2 ◐ minimax-m3 \(\+1 more\)/, `deepest leaf's model wins: ${line}`);
    assert.match(line, /two 0\/2 ◐ glm-5\.2 \(\+1 more\)/, `and it is per-run, not global: ${line}`);
    assert.match(line, /three 0\/3 ◐ glm-5\.2 \(\+2 more\)/, `leaves, not distinct models: ${line}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
