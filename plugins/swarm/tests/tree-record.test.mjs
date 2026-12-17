// The run's write-ahead tree-record store: one file per tree, atomic writes, the
// malformed-record tolerance, and the deferred cleanup collect() and prune share.
import "./helpers/isolate-home.mjs";
import { after, test } from "node:test";
import { equal, ok, deepEqual, throws } from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  prepareIsolation, collect, treeDirFor, readTreeRecord, listTreeRecords, legacyTreeDirs,
  removeTreeRecord, sweepDeadTreeRecords,
} from "../src/worktree.mjs";
import { swarmHome } from "../src/config.mjs";
import { bindEngineClaim, unbindEngineClaim, EngineClaimLost, mutationLockPath } from "../src/engine-claim-guard.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { heldTrees } from "../src/prune-discover.mjs";
import { initRepo, cleanup, dropWorktree, CFG, ADD } from "./helpers/worktree-fixtures.mjs";

const previousHome = process.env.SWARM_HOME;
const ownedHome = mkdtempSync(join(tmpdir(), "swarm-tree-record-home-"));
process.env.SWARM_HOME = ownedHome;
after(() => {
  if (previousHome === undefined) delete process.env.SWARM_HOME;
  else process.env.SWARM_HOME = previousHome;
  cleanup(ownedHome);
});
const runDir = (name) => join(swarmHome(), "runs", "C--code-repo", name);
const recordPath = (resultsDir, name) => join(resultsDir, "trees", `${name}.json`);
const cfgWith = (treeRoot) => ({ ...CFG, treeRoot });
const treesDir = () => mkdtempSync(join(tmpdir(), "swarm-rec-trees-"));

test("listTreeRecords tolerates a half-written or malformed record instead of throwing", () => {
  const results = runDir("run-junk");
  try {
    mkdirSync(join(results, "trees"), { recursive: true });
    writeFileSync(recordPath(results, "good"), JSON.stringify({ name: "good", path: "/x", state: "ready" }));
    writeFileSync(recordPath(results, "junk"), "{not json");
    const recs = listTreeRecords(results);
    equal(recs.length, 1, "a malformed record is skipped, not fatal — discovery must not die on one bad file");
    equal(recs[0].name, "good");
    equal(readTreeRecord(results, "junk"), null);
  } finally { cleanup(results); }
});

test("legacyTreeDirs finds the wt-* trees a pre-upgrade run left in its run dir", () => {
  const results = runDir("run-legacyscan");
  try {
    mkdirSync(join(results, "wt-feat"), { recursive: true });
    mkdirSync(join(results, "wt-other"), { recursive: true });
    mkdirSync(join(results, "results"), { recursive: true });
    deepEqual(legacyTreeDirs(results).map((t) => t.name).sort(), ["feat", "other"]);
    deepEqual(legacyTreeDirs(results).map((t) => resolve(t.path)).sort(),
      [join(results, "wt-feat"), join(results, "wt-other")].map((p) => resolve(p)).sort());
  } finally { cleanup(results); }
});

test("collect drops the record of a swept tree, and keeps the record of a kept one", async () => {
  const repo = initRepo();
  const results = runDir("run-collect");
  const root = treesDir();
  try {
    const task = { id: "noop", originalCwd: repo, cwd: repo };
    const wt = await prepareIsolation(task, cfgWith(root), results, ADD(repo));
    collect(task, cfgWith(root), wt);
    equal(readTreeRecord(results, "noop"), null,
      "a swept tree's record must go too — a stale 'ready' path is a tree prune would try to delete twice");

    const keep = { id: "edit", originalCwd: repo, cwd: repo };
    const wt2 = await prepareIsolation(keep, cfgWith(root), results, ADD(repo));
    writeFileSync(join(wt2.path, "new.txt"), "work\n");
    equal(collect(keep, cfgWith(root), wt2).kept, true);
    equal(readTreeRecord(results, "edit").state, "ready", "a kept tree stays recorded");
  } finally {
    dropWorktree(repo, resolve(join(root, "C--code-repo", "run-collect", "edit")));
    cleanup(root, results, repo);
  }
});

test("a record naming a tree that is gone is still honoured, and the tree is re-created there", async () => {
  const repo = initRepo();
  const results = runDir("run-stale");
  const root = treesDir();
  const stale = join(root, "C--code-repo", "run-stale", "relocated", "impl");
  try {
    mkdirSync(join(results, "trees"), { recursive: true });
    writeFileSync(recordPath(results, "impl"),
      JSON.stringify({ name: "impl", path: stale, branch: "swarm/impl", repo, state: "ready" }));
    const wt = await prepareIsolation({ id: "impl", originalCwd: repo, cwd: repo }, cfgWith(root), results, ADD(repo));
    equal(wt.path, resolve(stale), "the record wins even when nothing is on disk yet — recomputing would strand the tree");
    ok(existsSync(join(wt.path, "a.txt")), "the tree is re-created where the record says");
  } finally {
    dropWorktree(repo, stale);
    cleanup(root, results, repo);
  }
});

// A record drop is a commit point like any other: a displaced engine must not delete the
// record its successor now owns.
test("collect refuses a displaced claim and leaves the successor's tree record", async () => {
  const repo = initRepo();
  const results = runDir("run-collect-displaced");
  const root = treesDir();
  const task = { id: "noop", originalCwd: repo, cwd: repo };
  const wt = await prepareIsolation(task, cfgWith(root), results, ADD(repo));
  try {
    writeFileSync(recordPath(results, "noop"),
      JSON.stringify({ name: "noop", path: "/successor/tree", state: "ready" }));
    bindEngineClaim(results, { path: join(results, "engine.lock"), ino: 1, line: "lost" }, () => false);
    try {
      throws(() => collect(task, cfgWith(root), wt), EngineClaimLost);
      equal(readTreeRecord(results, "noop")?.path, "/successor/tree",
        "a displaced engine must not delete the record its successor wrote");
    } finally { unbindEngineClaim(results); }
  } finally {
    dropWorktree(repo, wt.path);
    cleanup(root, results, repo);
  }
});

// Even under the bound claim, the record being dropped must still name the tree that was
// swept: a re-created tree of the same name keeps its own record.
test("collect keeps a record that names a different tree of the same name", async () => {
  const repo = initRepo();
  const results = runDir("run-collect-successor");
  const root = treesDir();
  const task = { id: "noop", originalCwd: repo, cwd: repo };
  const wt = await prepareIsolation(task, cfgWith(root), results, ADD(repo));
  try {
    writeFileSync(recordPath(results, "noop"),
      JSON.stringify({ name: "noop", path: "/successor/tree", state: "ready" }));
    bindEngineClaim(results, { path: join(results, "engine.lock"), ino: 1, line: "held" }, () => true);
    try {
      collect(task, cfgWith(root), wt);
      equal(readTreeRecord(results, "noop")?.path, "/successor/tree",
        "the swept tree's record must not take the successor's tree with it");
    } finally { unbindEngineClaim(results); }
  } finally {
    dropWorktree(repo, wt.path);
    cleanup(root, results, repo);
  }
});

// The tree is already gone when the record drop runs, so a fence the successor holds past
// its bound is a retryable cleanup outcome — it must not abort the scheduler mid-run.
test("a busy mutation fence during record cleanup is recorded, not thrown", async () => {
  const repo = initRepo();
  const results = runDir("run-collect-busy");
  const root = treesDir();
  const task = { id: "noop", originalCwd: repo, cwd: repo };
  const wt = await prepareIsolation(task, cfgWith(root), results, ADD(repo));
  try {
    writeFileSync(mutationLockPath(results), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    const c = collect(task, cfgWith(root), wt, { _mutationWaitMs: 20 });
    equal(c.kept, false, "the tree is still swept");
    equal(c.recordCleanup?.retryable, true, "the busy fence becomes a retryable cleanup outcome");
    ok(existsSync(recordPath(results, "noop")), "the record survives for the retry");
    ok(!existsSync(wt.path), "the tree itself was removed before the fence was attempted");
  } finally {
    dropWorktree(repo, wt.path);
    cleanup(root, results, repo);
  }
});

// The one consumer of collect's deferred outcome: run end retries every record whose tree
// is gone, and names the ones a live writer still fences instead of leaving them silent.
test("run-end sweep retries a deferred record drop and surfaces a still-fenced record", () => {
  const results = runDir("run-sweep-records");
  try {
    mkdirSync(join(results, "trees"), { recursive: true });
    writeFileSync(recordPath(results, "dead"), JSON.stringify({ name: "dead", path: join(results, "gone-tree") }));
    writeFileSync(recordPath(results, "live"), JSON.stringify({ name: "live", path: results }));
    deepEqual(sweepDeadTreeRecords(results), [], "nothing is stranded while the fence is free");
    ok(!existsSync(recordPath(results, "dead")), "collect's deferred drop is retried at run end");
    ok(existsSync(recordPath(results, "live")), "a record naming an existing path is not a dead record");

    writeFileSync(recordPath(results, "dead2"), JSON.stringify({ name: "dead2", path: join(results, "gone-again") }));
    writeFileSync(mutationLockPath(results), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    const stranded = sweepDeadTreeRecords(results, { waitMs: 20 });
    equal(stranded.length, 1, "a still-fenced record is returned, not thrown");
    equal(stranded[0].name, "dead2");
    ok(stranded[0].reason.includes(mutationLockPath(results)), stranded[0].reason);
    ok(existsSync(recordPath(results, "dead2")), "the record survives for the operator's retry");

    // EACCES / uninspectable tree path is preserved, never treated as ENOENT.
    writeFileSync(recordPath(results, "nas"), JSON.stringify({ name: "nas", path: join(results, "unreachable-nas") }));
    const eaccesFs = {
      readdirSync: () => ["nas.json"],
      readFileSync: (p, enc) => readFileSync(p, enc),
      statSync: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
      rmSync: () => { throw new Error("must not unlink an uninspectable tree record"); },
    };
    deepEqual(sweepDeadTreeRecords(results, { fs: eaccesFs }), []);
    ok(existsSync(recordPath(results, "nas")), "an EACCES path keeps its record");
  } finally {
    cleanup(results);
  }
});

// A record the identity check cannot read proves no path, so it is not the sweep's to drop.
test("a record the identity check cannot read is preserved", () => {
  const results = runDir("run-unreadable-record");
  try {
    mkdirSync(join(results, "trees"), { recursive: true });
    writeFileSync(recordPath(results, "impl"), JSON.stringify({ name: "impl", path: "/somewhere/impl" }));
    const unlinks = [];
    const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" });
    const drop = (readFileSync) => removeTreeRecord(results, "impl", { fs: { readFileSync, rmSync: (p) => unlinks.push(p) }, path: "/somewhere/impl" });
    drop(() => { throw eacces; });
    drop(() => "{not json");
    drop(() => JSON.stringify({ name: "impl", path: "/other" }));
    deepEqual(unlinks, [], "an unreadable, malformed or mismatched record is never unlinked");
    ok(existsSync(recordPath(results, "impl")), "the record survives for the next sweep");
  } finally {
    cleanup(results);
  }
});

test("a record whose path is not a string is malformed, never a discovery abort", () => {
  const results = runDir("run-badpath");
  const root = treesDir();
  try {
    mkdirSync(join(results, "trees"), { recursive: true });
    const goodTree = join(root, "C--code-repo", "run-badpath", "good");
    mkdirSync(goodTree, { recursive: true });
    writeFileSync(recordPath(results, "bad"), JSON.stringify({ name: "bad", path: 42 }));
    writeFileSync(recordPath(results, "good"), JSON.stringify({ name: "good", path: goodTree }));
    equal(readTreeRecord(results, "bad"), null, "a record whose path is not a string cannot name a tree");
    deepEqual(listTreeRecords(results).map((r) => r.name), ["good"], "the malformed record is skipped");
    equal(treeDirFor(results, "bad", cfgWith(root)), resolve(join(root, "C--code-repo", "run-badpath", "bad")),
      "the resolver takes its formula branch instead of throwing");
    deepEqual(heldTrees(results, { cfg: cfgWith(root) }).map((t) => t.name), ["good"],
      "discovery skips it rather than dying on one bad file");
  } finally { cleanup(root, results); }
});
