import "./helpers/isolate-home.mjs";
// `swarm migrate-home`: the move, its lease, its refusals, and the distro half. The helpers
// the other lanes add (claimMigrationLock, engineLive, heldTrees, rekeyServiceRuns...) are
// injected per call, so this tests the mover's ordering and file work on its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { migrateHome, cmdMigrateHome } from "../src/migrate-home.mjs";
import { setSink } from "../src/ui.mjs";
import { home, read, run, w } from "./helpers/migrate-fixture.mjs";

const eq = assert.equal, ok = assert.ok, de = assert.deepEqual;

// The parent plan's predicate, injected: the allowed subset, an empty results/, and a
// startup-only run.log. The real one lives in engine-lock.mjs.
const skeleton = (dir) => {
  const allowed = new Set([".gitignore", "results", "engine.lock", ".engine.mutation.lock", "bases.json", "manifest.json", "wsl.json", "run.log"]);
  const entries = readdirSync(dir);
  if (entries.some((n) => !allowed.has(n))) return false;
  if (existsSync(join(dir, "results")) && readdirSync(join(dir, "results")).length) return false;
  if (existsSync(join(dir, "run.log"))) {
    const events = readFileSync(join(dir, "run.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).event);
    if (events.some((e) => e !== "run-start" && e !== "bases")) return false;
  }
  return true;
};

test("local-only: moves runs/ and worktrees/ and reports the shipped wsl:null config", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); w(join(h, "worktrees", "R", "X", "leaf", ".keep"), "");
  const r = await run(h, { cfg: { wsl: null } });
  eq(r.code, 0, r.err.join("\n")); eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
  ok(!existsSync(join(h, "runs"))); ok(existsSync(join(h, ".worktrees", "R", "X", "leaf"))); ok(!existsSync(join(h, "worktrees")));
  ok(r.out.some((l) => l.includes("local-only (no WSL service configured)")), r.out.join("\n"));
  de(r.calls.releases, [join(h, ".migrate.lock")], "the lease is released");
});

test("merge: a post-upgrade output/ keeps its run and gains the old ones", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "old.json"), "old"); w(join(h, "runs", "Q", "Z", "results", "other.json"), "other");
  w(join(h, "output", "R", "Y", "results", "new.json"), "new");
  const r = await run(h, { cfg: { wsl: null } });
  eq(r.code, 0, r.err.join("\n"));
  eq(read(join(h, "output", "R", "X", "results", "old.json")), "old");
  eq(read(join(h, "output", "Q", "Z", "results", "other.json")), "other");
  eq(read(join(h, "output", "R", "Y", "results", "new.json")), "new"); ok(!existsSync(join(h, "runs")));
});

test("already migrated: an absent runs/ is a no-op that still reports", async () => {
  const h = home(); w(join(h, "output", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null } });
  eq(r.code, 0, r.err.join("\n")); ok(r.out.some((l) => /already migrated/.test(l)), r.out.join("\n"));
  eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
});

test("merge: a skeleton in output/ is emptied while the real old run moves in and its startup files survive", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a"); w(join(h, "runs", "R", "X", "bases.json"), "{\"r\":\"sha\"}");
  w(join(h, "output", "R", "X", "engine.lock"), "2026-01-01T00:00:00.000Z 999 win32:x\n");
  w(join(h, "output", "R", "X", "manifest.json"), "{\"cwd\":\"/r\"}"); w(join(h, "output", "R", "X", ".gitignore"), "!runs/\n");
  mkdirSync(join(h, "output", "R", "X", "results"));
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 0, r.err.join("\n")); eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
  eq(read(join(h, "output", "R", "X", "manifest.json")), "{\"cwd\":\"/r\"}", "the skeleton's manifest is preserved");
  eq(read(join(h, "output", "R", "X", "bases.json")), "{\"r\":\"sha\"}", "the old run's bases are preserved");
  ok(!existsSync(join(h, "output", "R", "X", "engine.lock")), "the dead claim is cleared");
  ok(!existsSync(join(h, "output", "R", "X", ".gitignore")), "the skeleton's gitignore is cleared"); ok(!existsSync(join(h, "runs")));
});

test("merge: a killed publisher's scratch is residue, not a second history", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const scratch = join(h, "output", "R", "X", ".engine.mutation.lock.999999.a1b2c3d4e5f6.tmp");
  w(scratch, "2026-01-01T00:00:00.000Z 999999 win32:x\n");
  const old = new Date(Date.now() - 120_000);
  utimesSync(scratch, old, old);
  const { unstartedRunSkeleton } = await import("../src/engine-lock.mjs");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton } });
  eq(r.code, 0, r.err.join("\n"));
  eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
  ok(!existsSync(scratch), "the abandoned publish temp is reaped by the mover");
});

// A temp younger than the sweep window may still be a writer's two-syscall publication.
// The refusal names the retry window; once aged, the mover reaps it and finishes.
test("merge: a fresh publication temp names its retry window, then self-heals once aged", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const scratch = join(h, "output", "R", "X", ".engine.mutation.lock.999999.a1b2c3d4e5f6.tmp");
  w(scratch, "line\n");
  const { unstartedRunSkeleton } = await import("../src/engine-lock.mjs");
  const first = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton } });
  eq(first.code, 1);
  ok(/wait \d+ s for it to age out/.test(first.err.join("\n")), first.err.join("\n"));
  ok(existsSync(scratch), "the young temp is kept");
  const old = new Date(Date.now() - 120_000);
  utimesSync(scratch, old, old);
  const second = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton } });
  eq(second.code, 0, second.err.join("\n"));
  ok(!existsSync(scratch), "the aged temp is reaped and the move completes");
  eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
});

test("merge: a destination skeleton holding only a WSL record merges instead of refusing its residue", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  w(join(h, "output", "R", "X", "wsl.json"), "{\"requester\":\"/mnt/c/Users/x/.swarm/output/R/X\"}");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 0, r.err.join("\n"));
  eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
  eq(read(join(h, "output", "R", "X", "wsl.json")), "{\"requester\":\"/mnt/c/Users/x/.swarm/output/R/X\"}",
    "the WSL record is preserved for the surviving run");
  ok(!existsSync(join(h, "runs")));
});

test("merge: both sides holding a real run refuses naming both paths and deletes nothing", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "old.json"), "old"); w(join(h, "output", "R", "X", "results", "new.json"), "new");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 1); ok(r.err.join("\n").includes(join(h, "runs", "R", "X")), r.err.join("\n"));
  ok(r.err.join("\n").includes(join(h, "output", "R", "X")), "both paths are named");
  ok(existsSync(join(h, "runs", "R", "X", "results", "old.json"))); ok(existsSync(join(h, "output", "R", "X", "results", "new.json")));
  de(r.calls.releases, [join(h, ".migrate.lock")], "the lease is released");
});

test("merge: a preserved startup file that differs on both sides refuses and deletes neither", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a"); w(join(h, "runs", "R", "X", "bases.json"), "{\"r\":\"old\"}");
  w(join(h, "output", "R", "X", "bases.json"), "{\"r\":\"new\"}");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 1); ok(r.err.join("\n").includes("bases.json"), r.err.join("\n"));
  eq(read(join(h, "runs", "R", "X", "bases.json")), "{\"r\":\"old\"}"); eq(read(join(h, "output", "R", "X", "bases.json")), "{\"r\":\"new\"}");
});

test("merge: two skeletons at one name keep the preserved files and clear both residues", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "bases.json"), "{\"r\":\"sha\"}"); w(join(h, "output", "R", "X", "engine.lock"), "line\n");
  w(join(h, "output", "R", "X", ".gitignore"), "!runs/\n"); mkdirSync(join(h, "output", "R", "X", "results"));
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 0, r.err.join("\n")); eq(read(join(h, "output", "R", "X", "bases.json")), "{\"r\":\"sha\"}");
  ok(!existsSync(join(h, "output", "R", "X", "engine.lock"))); ok(!existsSync(join(h, "output", "R", "X", ".gitignore")));
  ok(!existsSync(join(h, "runs")));
});

test("merge: a skeleton's leftover dead mutation mutex is cleared, not refused", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  w(join(h, "output", "R", "X", ".engine.mutation.lock"), "2026-01-01T00:00:00.000Z 999999 test-host\n");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 0, r.err.join("\n")); eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
  ok(!existsSync(join(h, "output", "R", "X", ".engine.mutation.lock")), "the dead mutex is cleared");
  ok(!existsSync(join(h, "runs")));
});

// A displaced claim is the same refusal on the destination as on the source: the mover
// validates both sides before it moves a preserved file, so it cannot report success while
// leaving an unresolved claim in the run dir it keeps.
test("merge: a destination skeleton holding a displaced claim refuses before anything moves", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const stale = join(h, "output", "R", "X", ".engine.mutation.lock.stale-999999-0");
  w(stale, `${new Date().toISOString()} 999999 test-host\n`);
  const { unstartedRunSkeleton } = await import("../src/engine-lock.mjs");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton } });
  eq(r.code, 1); ok(r.err.join("\n").includes(stale), r.err.join("\n"));
  ok(existsSync(stale), "the displaced claim is preserved");
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")), "the source run was not moved");
});

// The mover's own filesystem adapter must carry the publication capabilities the shared
// restore needs; a nine-method subset made the no-hard-link republish a TypeError.
test("the mover's filesystem adapter republishes a displaced claim without hard links", async () => {
  const h = home();
  const { realFs } = await import("../src/migrate-home.mjs");
  const { restoreLockClaim } = await import("../src/lock-file.mjs");
  const nodeFs = await import("node:fs");
  const lock = join(h, "engine.lock");
  const line = `${new Date().toISOString()} 1111 test-host`;
  w(lock, `${line}\n`);
  const stale = `${lock}.stale-1111-0`;
  nodeFs.renameSync(lock, stale);
  const fs = { ...realFs(), linkSync: () => { throw Object.assign(new Error("links"), { code: "EPERM" }); } };
  eq(restoreLockClaim(stale, lock, { fs, line }), "republished",
    "the adapter can open, fstat, write and close the republished claim");
  eq(read(lock), `${line}\n`);
  ok(!existsSync(stale));
});

test("merge: a mutation mutex whose holder cannot be proven dead refuses and deletes nothing", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  w(join(h, "output", "R", "X", ".engine.mutation.lock"), "2026-01-01T00:00:00.000Z 999999 test-host\n");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton, engineAlive: () => true } });
  eq(r.code, 1); ok(r.err.join("\n").includes(".engine.mutation.lock"), r.err.join("\n"));
  ok(existsSync(join(h, "output", "R", "X", ".engine.mutation.lock")), "a live mutex is never cleared");
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")), "nothing moved");
});

test("merge: a foreign-host mutation mutex is not provably dead, so it refuses", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  w(join(h, "output", "R", "X", ".engine.mutation.lock"), "2026-01-01T00:00:00.000Z 999999 other-host\n");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 1); ok(existsSync(join(h, "output", "R", "X", ".engine.mutation.lock")));
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")), "nothing moved");
});

test("merge: a re-run after a partial merge finishes the move", async () => {
  const h = home();
  w(join(h, "runs", "R", "X", "bases.json"), "{\"r\":\"sha\"}"); w(join(h, "runs", "R", "Y", "results", "b.json"), "b");
  w(join(h, "output", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null }, deps: { unstartedRunSkeleton: skeleton } });
  eq(r.code, 0, r.err.join("\n")); eq(read(join(h, "output", "R", "Y", "results", "b.json")), "b");
  eq(read(join(h, "output", "R", "X", "results", "a.json")), "a"); eq(read(join(h, "output", "R", "X", "bases.json")), "{\"r\":\"sha\"}");
  ok(!existsSync(join(h, "runs")));
});

test("trees: merges an empty old skeleton into a populated .worktrees leaf and keeps its record", async () => {
  const h = home(); mkdirSync(join(h, "worktrees", "R", "X", "leaf"), { recursive: true });
  w(join(h, ".worktrees", "R", "X", "leaf", "work.txt"), "kept"); w(join(h, "output", "R", "X", "trees", "leaf.json"), "{\"path\":\"x\"}");
  const r = await run(h, { cfg: { wsl: null } });
  eq(r.code, 0, r.err.join("\n")); eq(read(join(h, ".worktrees", "R", "X", "leaf", "work.txt")), "kept");
  ok(!existsSync(join(h, "worktrees"))); ok(r.out.some((l) => l.includes("worktrees/ → .worktrees/: merged")), "the first run reports the merge");
  eq(read(join(h, "output", "R", "X", "trees", "leaf.json")), "{\"path\":\"x\"}");
});

test("trees: a leaf populated on both sides refuses naming both paths", async () => {
  const h = home(); w(join(h, "worktrees", "R", "X", "leaf", "old.txt"), "old"); w(join(h, ".worktrees", "R", "X", "leaf", "new.txt"), "new");
  const r = await run(h, { cfg: { wsl: null } });
  eq(r.code, 1); ok(r.err.join("\n").includes(join(h, "worktrees", "R", "X", "leaf")), r.err.join("\n"));
  ok(r.err.join("\n").includes(join(h, ".worktrees", "R", "X", "leaf")), "both tree paths are named");
  ok(existsSync(join(h, "worktrees", "R", "X", "leaf", "old.txt"))); ok(existsSync(join(h, ".worktrees", "R", "X", "leaf", "new.txt")));
});

test("refusal: a live engine claim stops the move and names swarm stop and the manual engine.lock deletion", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null }, deps: { engineLive: (dir) => dir === join(h, "runs", "R", "X") } });
  eq(r.code, 1); const text = r.err.join("\n");
  ok(text.includes("swarm stop"), text); ok(text.includes(join(h, "runs", "R", "X", "engine.lock")), text);
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")), "nothing is renamed"); de(r.calls.releases, [join(h, ".migrate.lock")]);
});

test("refusal: a live heartbeat blocks, a finished heartbeat does not, and no heartbeat file is never live", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); const dir = join(h, "runs", "R", "X");
  const finished = await run(h, { cfg: { wsl: null }, deps: { readHeartbeat: () => ({ pid: 1 }), runLiveness: (d) => (d === dir ? { finishedMs: 1, stoppedMs: null, abortedMs: null } : { finishedMs: null, stoppedMs: null, abortedMs: null }) } });
  eq(finished.code, 0, finished.err.join("\n")); ok(existsSync(join(h, "output", "R", "X", "results", "a.json")));
  const h2 = home(); w(join(h2, "runs", "R", "X", "results", "a.json"), "a");
  const live = await run(h2, { cfg: { wsl: null }, deps: { readHeartbeat: () => ({ pid: 1 }), runLiveness: () => ({ finishedMs: null, stoppedMs: null, abortedMs: null }) } });
  eq(live.code, 1, "a live heartbeat refuses");
  const h3 = home(); w(join(h3, "runs", "R", "X", "results", "a.json"), "a");
  const none = await run(h3, { cfg: { wsl: null }, deps: { readHeartbeat: () => null, runLiveness: () => ({ finishedMs: null, stoppedMs: null, abortedMs: null }) } });
  eq(none.code, 0, "no heartbeat file is not live, whatever runLiveness would say");
});

test("refusal: a held old tree names swarm prune and moves nothing", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); const tree = join(h, "worktrees", "R", "X", "leaf");
  const calls = [];
  const r = await run(h, { cfg: { wsl: null }, deps: { heldTrees: (dir, opts) => { calls.push([dir, opts]); return [{ path: tree }]; } } });
  eq(r.code, 1); ok(r.err.join("\n").includes("swarm prune"), r.err.join("\n")); ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")));
  eq(calls[0][1].within[0], join(h, "worktrees"), "the old root is the inventory root"); eq(calls[0][1].cfg.treeRoot, join(h, "worktrees"));
});

test("refusal: a recordless registration under the old root names the exact git worktree remove", async () => {
  const h = home(); const repo = join(h, "repo"), tree = join(h, "worktrees", "R", "X", "leaf");
  mkdirSync(repo, { recursive: true });
  w(join(h, "runs", "R", "X", "bases.json"), JSON.stringify({ [repo]: "0".repeat(40) })); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null }, deps: { worktreeList: () => [{ path: tree }], runOfTree: () => join(h, "runs", "R", "X") } });
  eq(r.code, 1); ok(r.err.join("\n").includes(`git -C ${repo} worktree remove --force ${tree}`), r.err.join("\n"));
});

test("registry: a registration already under .worktrees/ does not block the move", async () => {
  const h = home(); const repo = join(h, "repo"), dest = join(h, ".worktrees", "R", "X", "leaf");
  mkdirSync(repo, { recursive: true });
  w(join(h, "runs", "R", "X", "bases.json"), JSON.stringify({ [repo]: "0".repeat(40) })); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  w(join(dest, "work.txt"), "kept");
  const r = await run(h, { cfg: { wsl: null }, deps: { worktreeList: () => [{ path: dest }] } });
  eq(r.code, 0, r.err.join("\n")); eq(read(join(dest, "work.txt")), "kept");
});

test("refusal: git that cannot answer the inventory refuses and renames nothing", async () => {
  const h = home(); const repo = join(h, "repo");
  mkdirSync(repo, { recursive: true });
  w(join(h, "runs", "R", "X", "bases.json"), JSON.stringify({ [repo]: "0".repeat(40) })); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null }, deps: { worktreeList: () => null } });
  eq(r.code, 1); ok(r.err.join("\n").includes(repo), r.err.join("\n")); ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")));
  de(r.calls.releases, [join(h, ".migrate.lock")]);
});

test("registry: deleted historical repos (WSL snapshots, removed worktrees) are skipped without calling git", async () => {
  const h = home();
  const gone = join(h, "deleted-worktree");
  w(join(h, "runs", "R", "X", "bases.json"), JSON.stringify({
    "/home/ubuntu/.swarm-service/snapshots/deadbeef/0-repo": "0".repeat(40),
    [gone]: "1".repeat(40),
  }));
  w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const queried = [];
  const r = await run(h, { cfg: { wsl: null }, deps: { worktreeList: (_git, repo) => { queried.push(repo); return null; } } });
  eq(r.code, 0, r.err.join("\n"));
  de(queried, [], "non-existent repos are never passed to git worktree list");
  eq(read(join(h, "output", "R", "X", "results", "a.json")), "a");
});

test("deps: the default wiring reads a finished run's liveness (heartbeat present, summary finished)", async () => {
  // The `run()` helper fakes every dependency; this test leaves `readHeartbeat` and
  // `runLiveness` at their real defaults so a wrong module wiring cannot hide here.
  const h = home(); const dir = join(h, "runs", "R", "X");
  const summary = { started: "2026-01-01T00:00:00.000Z", finished: "2026-01-01T00:01:00.000Z" };
  w(join(dir, "run.log"), `${JSON.stringify({ ts: summary.started, event: "run-start" })}\n`);
  w(join(dir, "summary.json"), JSON.stringify(summary));
  w(join(dir, "heartbeat"), "2026-01-01T00:01:00.000Z 123\n");
  const out = [], err = [];
  const { code } = await migrateHome({
    home: h, cfg: { wsl: null }, env: {}, retries: 1, retryMs: 0,
    out: (l) => out.push(l), err: (l) => err.push(l), sleep: async () => {},
    deps: {
      claimMigrationLock: (x) => ({ ok: true, claim: { path: join(x, ".migrate.lock") } }),
      startLeaseRefresher: () => ({ stop() {}, lost: () => false }), releaseMigrationLock: () => {},
      heldTrees: () => [], worktreeList: () => [], refreshMigrationLock: () => true, wslSettings: () => null,
    },
  });
  eq(code, 0, err.join("\n"));
  eq(read(join(h, "output", "R", "X", "summary.json")), JSON.stringify(summary), "the finished run moved instead of being refused as live");
});

test("deps: a logless run uses summary.json and heartbeat staleness instead of reading as live", async () => {
  const wire = (h, extra = {}) => {
    const out = [], err = [];
    return migrateHome({
      home: h, cfg: { wsl: null }, env: {}, retries: 1, retryMs: 0, heartbeatMs: 1_000,
      out: (l) => out.push(l), err: (l) => err.push(l), sleep: async () => {},
      deps: {
        claimMigrationLock: (x) => ({ ok: true, claim: { path: join(x, ".migrate.lock") } }),
        startLeaseRefresher: () => ({ stop() {}, lost: () => false }), releaseMigrationLock: () => {},
        heldTrees: () => [], worktreeList: () => [], refreshMigrationLock: () => true, wslSettings: () => null,
        ...extra,
      },
    }).then((r) => ({ ...r, out, err }));
  };
  // 1. Finished summary + stale heartbeat, no run.log (e.g. run.log archived to run.log.gz)
  const h1 = home(); const d1 = join(h1, "runs", "R", "X");
  w(join(d1, "summary.json"), JSON.stringify({ started: "2026-01-01T00:00:00.000Z", finished: "2026-01-01T00:01:00.000Z" }));
  w(join(d1, "heartbeat"), "2026-01-01T00:01:00.000Z 123\n");
  const r1 = await wire(h1);
  eq(r1.code, 0, r1.err.join("\n"));
  ok(existsSync(join(h1, "output", "R", "X", "summary.json")), "archived finished run moved");

  // 2. No run.log, no summary, stale heartbeat -> aborted, not live
  const h2 = home(); const d2 = join(h2, "runs", "R", "X");
  const hb2 = join(d2, "heartbeat");
  w(hb2, "");
  const old = new Date(Date.now() - 60_000);
  utimesSync(hb2, old, old);
  const r2 = await wire(h2);
  eq(r2.code, 0, r2.err.join("\n"));
  ok(existsSync(join(h2, "output", "R", "X", "heartbeat")), "stale logless heartbeat moved");

  // 3. No run.log, no summary, fresh heartbeat -> live, refuses
  const h3 = home(); const d3 = join(h3, "runs", "R", "X");
  w(join(d3, "heartbeat"), `${new Date().toISOString()} 123\n`);
  const r3 = await wire(h3);
  eq(r3.code, 1, "fresh logless heartbeat must still refuse as live");
});

test("lease: claimed before the inventory, a refresher starts at once, and stop precedes release", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); const log = [];
  const r = await run(h, { cfg: { wsl: null }, deps: {
    claimMigrationLock: () => { log.push("claim"); return { ok: true, claim: { path: join(h, ".migrate.lock") } }; },
    startLeaseRefresher: () => { log.push("start"); return { stop() { log.push("stop"); }, lost: () => false }; },
    heldTrees: () => { log.push("inventory"); return []; }, releaseMigrationLock: () => log.push("release"),
    refreshMigrationLock: () => { log.push("refresh"); return true; } } });
  eq(r.code, 0, r.err.join("\n")); eq(log[0], "claim"); eq(log[1], "start"); ok(log.indexOf("inventory") > 1);
  ok(log.lastIndexOf("refresh") < log.indexOf("stop")); eq(log.at(-1), "release");
});

test("lease: a live lock refuses naming its host, pid and age, and renames nothing", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null }, deps: { claimMigrationLock: () => ({ ok: false, owner: { host: "win32:other", pid: 4242, mtimeMs: Date.now() - 90_000 } }) } });
  eq(r.code, 1); const text = r.err.join("\n");
  ok(text.includes("win32:other") && text.includes("4242"), text); ok(/(8|9)\ds old/.test(text), text);
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json"))); de(r.calls.releases, [], "no claim, nothing to release");
});

test("lease: an inventory timeout refuses, renames nothing and still releases the lock", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); const released = [];
  const r = await run(h, { cfg: { wsl: null }, deps: { heldTrees: () => { throw new Error("git worktree list timed out"); }, releaseMigrationLock: (claim) => released.push(claim.path) } });
  eq(r.code, 1); ok(r.err.join("\n").includes("timed out"), r.err.join("\n")); de(released, [join(h, ".migrate.lock")]);
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")));
});

test("lease: exhausted EPERM rename retries refuse, name the paths and release the lock", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); const real = await import("node:fs");
  const fs = { ...real, renameSync: () => { const e = new Error("busy"); e.code = "EPERM"; throw e; } };
  const r = await run(h, { cfg: { wsl: null }, fs, retries: 1 });
  eq(r.code, 1); ok(r.err.join("\n").includes("EPERM"), r.err.join("\n")); de(r.calls.releases, [join(h, ".migrate.lock")]);
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")));
});

test("lease: a takeover before the first move aborts and leaves the estate untouched", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null }, deps: { startLeaseRefresher: () => ({ stop() {}, lost: () => true }) } });
  eq(r.code, 1); ok(r.err.join("\n").includes("lease"), r.err.join("\n")); ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")));
  de(r.calls.releases, [join(h, ".migrate.lock")]);
});

test("lease: a handle that no longer matches the canonical lock aborts before moving", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: null }, deps: { refreshMigrationLock: () => false } });
  eq(r.code, 1); ok(existsSync(join(h, "runs", "R", "X", "results", "a.json"))); de(r.calls.releases, [join(h, ".migrate.lock")]);
});

test("service: a configured WSL service that is busy refuses before any move and names service stop", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); const probes = [];
  const r = await run(h, { cfg: { wsl: { distro: "d" } }, deps: { wslSettings: () => ({ distro: "d", port: 7444 }) }, fetchHealth: async ({ port, token }) => { probes.push({ port, token }); return { live: 2 }; } });
  eq(r.code, 1); ok(r.err.join("\n").includes("swarm service stop"), r.err.join("\n")); de(probes[0], { port: 7444, token: "tok" });
  ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")), "nothing moved"); de(r.calls.releases, [join(h, ".migrate.lock")]);
});

test("service: an unreachable configured service refuses (unreachable is not idle)", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: { distro: "d" } }, deps: { wslSettings: () => ({ distro: "d", port: 7444 }) }, fetchHealth: async () => { throw new Error("ECONNREFUSED"); } });
  eq(r.code, 1); ok(r.err.join("\n").includes("service"), r.err.join("\n")); ok(existsSync(join(h, "runs", "R", "X", "results", "a.json")));
});

test("service: an idle configured WSL moves the local stores, then drives the distro half once", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); w(join(h, "worktrees", "R", "X", "leaf", ".keep"), ""); const spawned = [];
  const r = await run(h, { cfg: { wsl: { distro: "Ubuntu" } }, deps: { wslSettings: () => ({ distro: "Ubuntu", port: 7332 }) }, pluginVersion: "1.2.3", fetchHealth: async () => ({ live: 0 }),
    wslRun: async ({ distro, script }) => { spawned.push({ distro, script, moved: existsSync(join(h, "output", "R", "X", "results", "a.json")) }); return { status: 0, stdout: "", stderr: "" }; } });
  eq(r.code, 0, r.err.join("\n")); eq(spawned.length, 1); eq(spawned[0].distro, "Ubuntu"); ok(spawned[0].moved, "the local runs move lands first");
  ok(spawned[0].script.includes('SWARM_HOME="$HOME/.swarm"'), spawned[0].script);
  ok(spawned[0].script.includes(`"$HOME"/'.swarm/plugin/1.2.3/scripts/swarm.mjs'`), spawned[0].script);
  ok(!spawned[0].script.includes("'$HOME"), "must not single-quote $HOME or bash passes it literally");
  ok(spawned[0].script.includes(`--requester-home '${h}'`), spawned[0].script); ok(!r.out.some((l) => l.includes("local-only")), r.out.join("\n"));
});

test("service: a failing distro half makes the mover exit non-zero", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a");
  const r = await run(h, { cfg: { wsl: { distro: "d" } }, deps: { wslSettings: () => ({ distro: "d", port: 7332 }) }, pluginVersion: "1.2.3", fetchHealth: async () => ({ live: 0 }), wslRun: async () => ({ status: 7, stdout: "", stderr: "no live lease" }) });
  eq(r.code, 7); ok(r.err.join("\n").includes("no live lease"), r.err.join("\n"));
});

test("idempotency: a second run reports already migrated for the results and tree roots", async () => {
  const h = home(); w(join(h, "runs", "R", "X", "results", "a.json"), "a"); w(join(h, "worktrees", "R", "X", "leaf", ".keep"), "");
  eq((await run(h, { cfg: { wsl: null } })).code, 0);
  const second = await run(h, { cfg: { wsl: null } });
  eq(second.code, 0, second.err.join("\n"));
  ok(second.out.some((l) => l.includes("runs/ → output/: already migrated")), second.out.join("\n"));
  ok(second.out.some((l) => l.includes("worktrees/ → .worktrees/: already migrated")), second.out.join("\n"));
});

test("cli: migrate-home rejects an unknown flag and a --requester-home with no value", async () => {
  const lines = []; const sink = { write: (l) => lines.push(l) }; const restore = setSink({ stdout: sink, stderr: sink });
  try { eq(await cmdMigrateHome(["--bogus"]), 1); eq(await cmdMigrateHome(["--distro", "--requester-home"]), 1); } finally { restore(); }
  ok(lines.some((l) => l.includes("migrate-home")), lines.join("\n"));
});

