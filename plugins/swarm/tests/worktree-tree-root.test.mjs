// Where a run's leaf trees live, and how the run remembers it: `treeRoot`, the
// record-aware resolver, and the write-ahead `<run>/trees/<name>.json` record.
//
// Split from worktree.test.mjs rather than appended to it: that file is already
// over the file-size ratchet's 500-line ceiling, so it may not grow.
import "./helpers/isolate-home.mjs";
import { after, test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import {
  prepareIsolation, treeDirFor, runOfTree, treeRootFor, outputRoot, legacyRunsRoot, readRoots, runRootsFor,
  readTreeRecord, listTreeRecords, WORKTREE_ADD_TIMEOUT_MS,
} from "../src/worktree.mjs";
import { swarmHome } from "../src/config.mjs";
import { unstartedRunSkeleton } from "../src/engine-lock.mjs";
import { git, initRepo, cleanup, dropWorktree, CFG, ADD } from "./helpers/worktree-fixtures.mjs";

// A run dir in the legacy shape — under <swarmHome>/runs/<encoded>/<run> — the shape
// runOfTree still has to invert while pre-upgrade history lives under runs/. Callers
// that hold the run's own results root pass it explicitly, as the migration readers do.
const previousHome = process.env.SWARM_HOME;
const ownedHome = mkdtempSync(join(tmpdir(), "swarm-tree-root-home-"));
process.env.SWARM_HOME = ownedHome;
after(() => {
  if (previousHome === undefined) delete process.env.SWARM_HOME;
  else process.env.SWARM_HOME = previousHome;
  cleanup(ownedHome);
});
const runDir = (name) => join(swarmHome(), "runs", "C--code-repo", name);
const recordPath = (resultsDir, name) => join(resultsDir, "trees", `${name}.json`);
// A cfg whose trees land somewhere the test owns, so nothing touches the real
// home and two runs of one test cannot collide.
const cfgWith = (treeRoot) => ({ ...CFG, treeRoot });
const treesDir = () => mkdtempSync(join(tmpdir(), "swarm-trees-"));

test("outputRoot is <swarmHome>/output — the data root for engine-chosen runs, never the scratch root", () => {
  equal(outputRoot(), resolve(join(swarmHome(), "output")), "the shipped default follows SWARM_HOME");
  equal(outputRoot(join(swarmHome(), "custom")), join(swarmHome(), "custom", "output"),
    "a supplied home roots it, so tests need not touch the env");
  equal(legacyRunsRoot(), resolve(join(swarmHome(), "runs")), "the legacy root is read-only, never a writer target");
});

test("readRoots unions only the roots that exist, output/ first; runRootsFor resolves a same-name pair", () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-roots-"));
  try {
    equal(readRoots(home).length, 0, "no results root yet");
    mkdirSync(join(home, "runs", "C--code-x", "sweep-1"), { recursive: true });
    deepEqual(readRoots(home), [join(home, "runs")], "the legacy root alone, with output/ absent");
    mkdirSync(join(home, "output"), { recursive: true });
    deepEqual(readRoots(home), [join(home, "output"), join(home, "runs")], "output/ first after the flip");

    equal(runRootsFor(home, "C--code-x", "absent"), null, "neither root holds the run");
    equal(runRootsFor(home, "C--code-x", "sweep-1"), join(home, "runs", "C--code-x", "sweep-1"),
      "only one root holds it: that root wins, even though the run dir is empty");
    const outRun = join(home, "output", "C--code-x", "sweep-1");
    mkdirSync(outRun, { recursive: true });
    equal(runRootsFor(home, "C--code-x", "sweep-1"), outRun,
      "both empty: the output/ spelling the writer mints");
    writeFileSync(join(outRun, "run.log"), "{}\n");
    equal(runRootsFor(home, "C--code-x", "sweep-1"), outRun,
      "an empty legacy side never outvotes the side holding history");
    writeFileSync(join(home, "runs", "C--code-x", "sweep-1", "run.log"), "{}\n");
    const conflict = runRootsFor(home, "C--code-x", "sweep-1");
    deepEqual(conflict.conflict, [outRun, join(home, "runs", "C--code-x", "sweep-1")],
      "both sides hold history: a conflict naming both paths, output/ first");
    equal(runRootsFor(home, "C--code-x", "sweep-1", { isSkeleton: (d) => d === outRun }), join(home, "runs", "C--code-x", "sweep-1"),
      "the injected classifier decides the empty side");
  } finally { cleanup(home); }
});

test("treeRootFor defaults to <swarmHome>/.worktrees and honours cfg.treeRoot", () => {
  equal(treeRootFor({}), resolve(join(swarmHome(), ".worktrees")), "the shipped default follows SWARM_HOME");
  equal(treeRootFor({ treeRoot: null }), resolve(join(swarmHome(), ".worktrees")),
    "the shipped Windows config's treeRoot: null falls back to the scratch dot-dir");
  equal(treeRootFor({ treeRoot: join(tmpdir(), "elsewhere") }), resolve(join(tmpdir(), "elsewhere")),
    "an operator-set treeRoot wins");
});

test("treeDirFor places a tree under treeRoot/<project>/<run>/<name>, never under the run dir", () => {
  const results = runDir("run-1");
  const root = treesDir();
  try {
    equal(treeDirFor(results, "impl", cfgWith(root)),
      resolve(join(root, "C--code-repo", "run-1", "impl")));
    ok(!treeDirFor(results, "impl", cfgWith(root)).startsWith(resolve(results)),
      "trees must not sit inside the run dir — that is the whole point of the scratch root");
  } finally { cleanup(root); }
});

test("runOfTree is treeDirFor's inverse for a new-layout tree, and the run dir for a legacy one", () => {
  const results = runDir("run-1");
  const root = treesDir();
  try {
    equal(runOfTree(treeDirFor(results, "impl", cfgWith(root)), cfgWith(root), { runsRoot: join(swarmHome(), "runs") }),
      resolve(results), "a tree under treeRoot resolves back to its run in the results root it came from");
    equal(runOfTree(join(results, "wt-impl"), cfgWith(root)), resolve(results),
      "a legacy <run>/wt-<name> tree still resolves to its run dir");
  } finally { cleanup(root); }
});

test("prepareIsolation creates the tree under treeRoot, not inside the run dir", async () => {
  const repo = initRepo();
  const results = runDir("run-create");
  const root = treesDir();
  try {
    const wt = await prepareIsolation({ id: "impl", originalCwd: repo, cwd: repo }, cfgWith(root), results, ADD(repo));
    equal(wt.path, resolve(join(root, "C--code-repo", "run-create", "impl")));
    ok(existsSync(join(wt.path, "a.txt")), "the tree is a real checkout");
    ok(!existsSync(join(results, "wt-impl")), "no wt- dir is left in the run dir");
  } finally {
    dropWorktree(repo, resolve(join(root, "C--code-repo", "run-create", "impl")));
    cleanup(root, results, repo);
  }
});

test("prepareIsolation records the tree — 'ready' after the add, with name/path/branch/repo", async () => {
  const repo = initRepo();
  const results = runDir("run-record");
  const root = treesDir();
  let wt;
  try {
    wt = await prepareIsolation({ id: "impl", originalCwd: repo, cwd: repo }, cfgWith(root), results, ADD(repo));
    const rec = readTreeRecord(results, "impl");
    ok(rec, "the run must record where it put the tree");
    equal(rec.state, "ready");
    equal(rec.name, "impl");
    equal(rec.path, wt.path);
    equal(rec.branch, "swarm/impl");
    equal(rec.repo, repo);
  } finally {
    dropWorktree(repo, wt.path);
    cleanup(root, results, repo);
  }
});

test("the record is written BEFORE the add: a failed add still leaves a 'creating' record", async () => {
  const repo = initRepo();
  const results = runDir("run-crash");
  const root = treesDir();
  try {
    let threw = null;
    try {
      await prepareIsolation({ id: "impl", originalCwd: repo, cwd: repo }, cfgWith(root), results,
        { addTimeoutMs: WORKTREE_ADD_TIMEOUT_MS, base: "0000000000000000000000000000000000000000" });
    } catch (e) { threw = e; }
    ok(threw, "an unresolvable base must fail the add");
    const rec = readTreeRecord(results, "impl");
    ok(rec, "a crash between record and add must never leave an UNRECORDED tree — prune resolves the record");
    equal(rec.state, "creating");
    equal(rec.path, resolve(join(root, "C--code-repo", "run-crash", "impl")));
  } finally { cleanup(root, results, repo); }
});

test("the resolver reuses a legacy <run>/wt-<name> tree that is still registered", async () => {
  const repo = initRepo();
  const results = runDir("run-legacy");
  const root = treesDir();
  const legacy = join(results, "wt-impl");
  try {
    mkdirSync(results, { recursive: true });
    git(["worktree", "add", legacy, "-b", "swarm/impl"], repo);
    ok(existsSync(join(legacy, "a.txt")), "legacy tree registered");
    writeFileSync(join(legacy, "partial.txt"), "kept work\n");

    const wt = await prepareIsolation({ id: "impl", originalCwd: repo, cwd: repo }, cfgWith(root), results, ADD(repo));
    equal(wt.path, resolve(legacy), "resuming a legacy run must re-enter its tree, not compute the new path");
    equal(wt.reused, true);
    ok(existsSync(join(wt.path, "partial.txt")), "the legacy tree's work survives the resume");
  } finally {
    dropWorktree(repo, legacy);
    cleanup(root, results, repo);
  }
});

test("the record outranks the legacy scan and the formula — a moved tree is still found", async () => {
  const repo = initRepo();
  const results = runDir("run-moved");
  const root = treesDir();
  const moved = join(root, "somewhere-else", "impl");
  try {
    mkdirSync(results, { recursive: true });
    mkdirSync(dirname(moved), { recursive: true });
    git(["worktree", "add", moved, "-b", "swarm/impl"], repo);
    ok(existsSync(join(moved, "a.txt")), "tree registered off the formula");
    mkdirSync(join(results, "trees"), { recursive: true });
    writeFileSync(recordPath(results, "impl"),
      JSON.stringify({ name: "impl", path: moved, branch: "swarm/impl", repo, state: "ready" }));

    const wt = await prepareIsolation({ id: "impl", originalCwd: repo, cwd: repo }, cfgWith(root), results, ADD(repo));
    equal(wt.path, resolve(moved), "the record is authoritative — recomputing would point at a tree that does not exist");
  } finally {
    dropWorktree(repo, moved);
    cleanup(root, results, repo);
  }
});

test("a branch held by another run's tree names that RUN dir, not the tree under treeRoot", async () => {
  const repo = initRepo();
  const runA = runDir("run-holder-a");
  const runB = runDir("run-holder-b");
  const root = treesDir();
  let first;
  try {
    first = await prepareIsolation({ id: "x", originalCwd: repo, cwd: repo }, cfgWith(root), runA, ADD(repo));
    let error = null;
    try { await prepareIsolation({ id: "x", originalCwd: repo, cwd: repo }, cfgWith(root), runB, ADD(repo)); }
    catch (e) { error = e; }
    ok(error, "a branch already checked out elsewhere must throw");
    equal(error.message.match(/swarm prune ([^)]+)\)/)?.[1], resolve(runA).replaceAll("\\", "/"),
      "the tree is no longer the run dir's child — dirname() would hand prune a path with no run.log");
  } finally {
    if (first) dropWorktree(repo, first.path);
    cleanup(root, runA, runB, repo);
  }
});

test("two concurrent writer leaves in one run each leave their own record", async () => {
  const repo = initRepo();
  const results = runDir("run-concurrent");
  const root = treesDir();
  const base = ADD(repo).base;
  const worktreeModule = new URL("../src/worktree.mjs", import.meta.url).href;
  const childSource = `
    const [moduleUrl, repo, results, root, name, base] = process.argv.slice(1);
    const { prepareIsolation, WORKTREE_ADD_TIMEOUT_MS } = await import(moduleUrl);
    const cfg = { worktreeBranchPrefix: "swarm/", treeRoot: root };
    await prepareIsolation({ id: name, originalCwd: repo, cwd: repo }, cfg, results,
      { addTimeoutMs: WORKTREE_ADD_TIMEOUT_MS, base });
  `;
  const paths = ["alpha", "beta"].map((name) => treeDirFor(results, name, cfgWith(root)));
  const runChild = (name) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childSource,
      worktreeModule, repo, results, root, name, base], { windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rejectPromise);
    child.once("close", (code) => code === 0 ? resolvePromise() :
      rejectPromise(new Error(`writer ${name} exited ${code}: ${stderr}`)));
  });
  try {
    await Promise.all([runChild("alpha"), runChild("beta")]);
    deepEqual(readdirSync(join(results, "trees")).sort(), ["alpha.json", "beta.json"],
      "concurrent writers must not overwrite or lose one another's records");
    for (const name of ["alpha", "beta"]) {
      equal(readTreeRecord(results, name)?.state, "ready");
      ok(existsSync(join(treeDirFor(results, name, cfgWith(root)), "a.txt")),
        `${name} has its own checked out tree`);
    }
  } finally {
    for (const path of paths) dropWorktree(repo, path);
    cleanup(root, results, repo);
  }
});
test("two writer leaves in one run each get their own record file", async () => {
  const repo = initRepo();
  const results = runDir("run-two");
  const root = treesDir();
  const paths = [];
  try {
    for (const name of ["alpha", "beta"]) {
      paths.push((await prepareIsolation({ id: name, originalCwd: repo, cwd: repo }, cfgWith(root), results, ADD(repo))).path);
    }
    equal(paths[0] === paths[1], false, "distinct names are distinct trees");
    deepEqual(readdirSync(join(results, "trees")).sort(), ["alpha.json", "beta.json"],
      "one file per tree — a shared file is a read-modify-write race between concurrent leaves");
    equal(readTreeRecord(results, "alpha").name, "alpha");
    equal(readTreeRecord(results, "beta").name, "beta");
    equal(listTreeRecords(results).length, 2);
  } finally {
    for (const p of paths) dropWorktree(repo, p);
    cleanup(root, results, repo);
  }
});


test("a failed git listing is never cached as the pass's answer", () => {
  const results = runDir("run-memo");
  const root = treesDir();
  const notRepo = treesDir();
  try {
    const memo = new Map();
    treeDirFor(results, "impl", cfgWith(root), { repo: notRepo, listMemo: memo });
    equal(memo.size, 0, "a listing git could not answer must be retried by the next caller");
  } finally { cleanup(root, results, notRepo); }
});

test("a branch holder whose tail also has a startup-residue side is not ambiguous", async () => {
  const repo = initRepo();
  const runA = join(swarmHome(), "output", "C--code-repo", "run-holder-a");
  const residue = join(swarmHome(), "runs", "C--code-repo", "run-holder-a");
  const runB = join(swarmHome(), "output", "C--code-repo", "run-holder-b");
  const root = treesDir();
  let first;
  try {
    mkdirSync(runA, { recursive: true });
    writeFileSync(join(runA, "run.log"), "{}\n");
    mkdirSync(join(residue, "results"), { recursive: true });
    first = await prepareIsolation({ id: "x", originalCwd: repo, cwd: repo }, cfgWith(root), runA, ADD(repo));
    let error = null;
    try {
      await prepareIsolation({ id: "x", originalCwd: repo, cwd: repo }, cfgWith(root), runB,
        { ...ADD(repo), isSkeleton: unstartedRunSkeleton });
    } catch (e) { error = e; }
    ok(error, "a branch already checked out elsewhere must throw");
    ok(!/ambiguous/.test(error.message), `startup residue is not a competing run: ${error.message}`);
    ok(error.message.includes(resolve(runA).replaceAll("\\", "/")), `the holder's live run dir is named: ${error.message}`);
  } finally {
    if (first) dropWorktree(repo, first.path);
    cleanup(root, runA, residue, runB, repo);
  }
});
