// Run-end reclaim: a real worktree, a real git repo, and a leaf that leaves a build dir
// behind. The scheduler must take the ignored bytes and never the work.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runPlan } from "../src/scheduler.mjs";
import { runLiveness } from "../src/runlog.mjs";
import { CFG, tmp, task, plan, fakeSpawnFactory, makeIo, streamOut, initGitRepo, commitAllInRepo, fakeWorktree } from "./helpers/scheduler-fixtures.mjs";

const LOG = (dir) => readFileSync(join(dir, "run.log"), "utf8");

// A leaf edits its tree for real: it writes a build dir (ignored) and a work file it commits,
// so the tree is kept for its work — the only state in which run-end reclaim has anything to do.
function leafLeavesBuildDir() {
  return fakeSpawnFactory((call) => {
    const tree = call.opts.cwd;
    mkdirSync(join(tree, "target", "debug"), { recursive: true });
    writeFileSync(join(tree, "target", "debug", "obj.o"), "x".repeat(2048));
    writeFileSync(join(tree, "work.txt"), "leaf work\n");
    spawnSync("git", ["add", "work.txt"], { cwd: tree, windowsHide: true });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false",
      "commit", "-qm", "leaf"], { cwd: tree, windowsHide: true });
    return { output: streamOut("done", "sess-reclaim") };
  });
}

function repoWithIgnoredTarget() {
  const repo = initGitRepo();
  writeFileSync(join(repo, ".gitignore"), "target/\n");
  commitAllInRepo(repo, "ignore target");
  return repo;
}

function cleanup(dir, r) {
  for (const tree of r?.worktreesKept ?? []) rmSync(tree.path, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}

test("a run that keeps a real tree removes its target/, logs reclaimed, and still reads finished", async () => {
  const dir = tmp();
  const repo = repoWithIgnoredTarget();
  const cfg = { ...CFG, reclaimDirs: ["target"] };
  let r;
  try {
    const p = plan(dir, [task("impl", { worktreeName: "impl", cwd: repo, originalCwd: repo })]);
    r = await runPlan(p, cfg, makeIo(leafLeavesBuildDir()));
    equal(r.worktreesKept.length, 1, "the leaf's committed work keeps its tree");
    const tree = r.worktreesKept[0].path;
    ok(existsSync(tree), "the tree itself remains");
    ok(existsSync(join(tree, "work.txt")), "the leaf's work remains");
    ok(!existsSync(join(tree, "target")), "the ignored build dir is gone");

    const events = LOG(p.resultsDir).trim().split("\n").map((l) => JSON.parse(l));
    const reclaimed = events.find((e) => e.event === "reclaimed");
    ok(reclaimed, "run.log records where the bytes went");
    equal(reclaimed.path, tree);
    ok(reclaimed.bytes > 0, `a non-zero byte count: ${reclaimed.bytes}`);
    ok(reclaimed.removed.includes(join(tree, "target")), JSON.stringify(reclaimed.removed));

    // The event lands AFTER the summary was written; liveness must still read the run finished.
    ok(statSync(join(p.resultsDir, "run.log")).mtimeMs >= statSync(join(p.resultsDir, "summary.json")).mtimeMs,
      "the reclaimed event is appended after the summary");
    ok(runLiveness(p.resultsDir).finishedMs != null, "a run whose log grew after its summary still reads finished");
  } finally {
    cleanup(dir, r);
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a config without reclaimDirs reclaims nothing and logs no reclaim-failed", async () => {
  const dir = tmp();
  const repo = repoWithIgnoredTarget();
  let r;
  try {
    const p = plan(dir, [task("impl", { worktreeName: "impl", cwd: repo, originalCwd: repo })]);
    r = await runPlan(p, CFG, makeIo(leafLeavesBuildDir()));
    const tree = r.worktreesKept[0].path;
    ok(existsSync(join(tree, "target", "debug", "obj.o")), "no key means reclaim is off");
    ok(!LOG(p.resultsDir).includes('"event":"reclaim-failed"'), "nothing failed");
    ok(!LOG(p.resultsDir).includes('"event":"reclaimed"'), "nothing was reclaimed");
  } finally {
    cleanup(dir, r);
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an injected _reclaim that throws logs reclaim-failed, and the run still returns its summary", async () => {
  const dir = tmp();
  try {
    const p = plan(dir, [task("a")]);
    const io = makeIo(fakeSpawnFactory(() => ({ output: streamOut("done", "sess-throw") })), { worktree: fakeWorktree([]) });
    const r = await runPlan(p, CFG, io, { _reclaim: () => { throw new Error("boom"); } });
    equal(r.summary.tasks.find((t) => t.id === "a").state, "ok");
    ok(existsSync(r.summaryPath), "the summary is written before reclaim runs");
    const failed = LOG(p.resultsDir).split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e?.event === "reclaim-failed");
    ok(failed, "the failure is recorded");
    ok(String(failed.reason).includes("boom"), failed.reason);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run end drops a record whose tree is gone — collect's deferred cleanup is retried", async () => {
  const dir = tmp();
  try {
    const p = plan(dir, [task("a")]);
    mkdirSync(join(p.resultsDir, "trees"), { recursive: true });
    writeFileSync(join(p.resultsDir, "trees", "dead.json"), JSON.stringify({ name: "dead", path: join(dir, "no-such-tree") }));
    const r = await runPlan(p, CFG, makeIo(fakeSpawnFactory(() => ({ output: streamOut("done", "sess-record") })), { worktree: fakeWorktree([]) }));
    ok(!existsSync(join(p.resultsDir, "trees", "dead.json")), "a record naming a removed tree does not survive the run");
    equal(r.summary.tasks.find((t) => t.id === "a").state, "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reclaim is skipped on an ask pass and runs on the original run", async () => {
  const dir = tmp();
  try {
    const p = plan(dir, [task("a")]);
    let normalCalls = 0;
    const first = await runPlan(p, CFG, makeIo(fakeSpawnFactory(() => ({ output: streamOut("first", "sess-one") })), { worktree: fakeWorktree([]) }),
      { _reclaim: () => { normalCalls++; return []; } });
    equal(normalCalls, 1, "a finished run reclaims once");

    let askCalls = 0;
    const asked = await runPlan(p, CFG, makeIo(fakeSpawnFactory(() => ({ output: streamOut("answer", "sess-two") })), { worktree: fakeWorktree([]) }),
      { ask: { taskId: "a", question: "why?" }, _reclaim: () => { askCalls++; return []; } });
    equal(askCalls, 0, "an ask re-enters a finished run and must not reclaim");
    equal(asked.summary.tasks.find((t) => t.id === "a").state, "ok");
    equal(first.summary.tasks.find((t) => t.id === "a").state, "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
