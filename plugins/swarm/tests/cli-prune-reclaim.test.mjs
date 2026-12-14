// `swarm prune` frees a kept tree's ignored build dirs and never its work. Prune keeps a
// row for the branch it cannot prove landed, and the build dir is the bulk of its bytes.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cmdPrune } from "../scripts/cmd-prune.mjs";
import { setSink } from "../src/ui.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";
import { commitAll, gateConfig, gitOut, tmp } from "./helpers/cli-fixture.mjs";
import { prepareIsolation, WORKTREE_ADD_TIMEOUT_MS } from "../src/worktree.mjs";
import { initPruneRepo, writeFinishedRun, unlinkedTree, dropSnapPrune } from "./helpers/prune-fixture.mjs";

const cliCfg = (dir) => ({ worktreeBranchPrefix: "swarm/", treeRoot: join(dir, "home", "worktrees") });
const configFor = (dir, extra = {}) => ({ ...cliCfg(dir), reclaimDirs: ["target"], ...extra });
const env = (dir) => ({ SWARM_HOME: join(dir, "home") });

// A repo that ignores `target/`, with every fixture's config naming it.
function repoIgnoringTarget() {
  const repo = initPruneRepo();
  writeFileSync(join(repo, ".gitignore"), "target/\n");
  commitAll(repo, "ignore target");
  return repo;
}

// A kept tree that holds unlanded work *and* an ignored build dir: the row prune refuses,
// and the bytes it should still free.
async function keptTreeWithBuildDir(dir, repo, name = "impl") {
  const resultsDir = join(dir, "out");
  mkdirSync(resultsDir, { recursive: true });
  const wt = await prepareIsolation({ id: name, originalCwd: repo, cwd: repo }, cliCfg(dir), resultsDir,
    { addTimeoutMs: WORKTREE_ADD_TIMEOUT_MS, base: gitOut(["rev-parse", "HEAD"], repo) });
  mkdirSync(join(wt.path, "target", "debug"), { recursive: true });
  writeFileSync(join(wt.path, "target", "debug", "obj.o"), "x".repeat(4096));
  writeFileSync(join(wt.path, "work.txt"), "unlanded\n");
  commitAll(wt.path, "unlanded work");
  return { resultsDir, wt };
}

// cmd-prune takes its injection through the options object, and swarm.mjs does not pass
// one, so a throwing reclaim has to be driven directly. Config comes from SWARM_CONFIG,
// exactly as it does for the dispatching CLI.
async function pruneDirect(dir, args, reclaimTree) {
  const cfgPath = join(dir, "config.json");
  writeFileSync(cfgPath, gateConfig(configFor(dir)));
  const prev = process.env.SWARM_CONFIG;
  process.env.SWARM_CONFIG = cfgPath;
  let stdout = "", stderr = "";
  const restore = setSink({ stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: (s) => { stderr += s; return true; } } });
  try {
    return { status: await cmdPrune([join(dir, "out"), ...args], { usage: "", _reclaimTree: reclaimTree }), stdout, stderr };
  } finally {
    restore();
    if (prev === undefined) delete process.env.SWARM_CONFIG; else process.env.SWARM_CONFIG = prev;
  }
}

test("prune reclaims a kept tree's target/, keeps the tree and branch, and still exits 1", async () => {
  const repo = repoIgnoringTarget();
  const dir = tmp();
  try {
    const { resultsDir, wt } = await keptTreeWithBuildDir(dir, repo);
    writeFinishedRun(resultsDir, [{ name: "impl", branch: wt.branch, path: wt.path }]);

    const r = await runCliInProcess(["prune", resultsDir], { cwd: dir, env: env(dir), config: configFor(dir) });
    equal(r.status, 1, r.stdout + r.stderr);
    ok(/reclaimed .* from /i.test(r.stdout), `prune names what it freed: ${r.stdout}`);
    ok(r.stdout.includes(wt.path), r.stdout);

    ok(!existsSync(join(wt.path, "target")), "the ignored build dir is gone");
    ok(existsSync(wt.path), "the tree holding the unlanded work remains");
    ok(existsSync(join(wt.path, "work.txt")), "the unlanded work remains");
    ok(gitOut(["branch", "--list", wt.branch], repo), "the unlanded branch remains");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("prune --dry-run names the dir it would reclaim and removes nothing", async () => {
  const repo = repoIgnoringTarget();
  const dir = tmp();
  try {
    const { resultsDir, wt } = await keptTreeWithBuildDir(dir, repo);
    writeFinishedRun(resultsDir, [{ name: "impl", branch: wt.branch, path: wt.path }]);

    const r = await runCliInProcess(["prune", resultsDir, "--dry-run"], { cwd: dir, env: env(dir), config: configFor(dir) });
    equal(r.status, 0, r.stdout + r.stderr);
    ok(/would reclaim /i.test(r.stdout), r.stdout);
    ok(r.stdout.includes(join(wt.path, "target")), `the dry run names the dir itself: ${r.stdout}`);
    ok(existsSync(join(wt.path, "target", "debug", "obj.o")), "dry-run removes nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a reclaim that throws prints could not reclaim, keeps the exit code, and still rewrites the summary", async () => {
  const repo = repoIgnoringTarget();
  const dir = tmp();
  try {
    const { resultsDir, wt } = await keptTreeWithBuildDir(dir, repo);
    writeFinishedRun(resultsDir, [{ name: "impl", branch: wt.branch, path: wt.path }]);
    // A row whose path is gone is dropped by any live prune's rewrite; its survival after a
    // throwing reclaim would prove the rewrite never ran.
    const summary = JSON.parse(readFileSync(join(resultsDir, "summary.json"), "utf8"));
    summary.worktreesKept.push({ name: "gone", branch: "swarm/gone", path: join(dir, "home", "worktrees", "gone") });
    writeFileSync(join(resultsDir, "summary.json"), JSON.stringify(summary));

    const r = await pruneDirect(dir, [], () => { throw new Error("boom"); });
    equal(r.status, 1, r.stdout + r.stderr);
    ok(r.stderr.includes("could not reclaim"), r.stderr);
    ok(r.stderr.includes("boom"), r.stderr);
    ok(existsSync(join(wt.path, "target")), "a failed reclaim leaves the dir alone");
    const after = JSON.parse(readFileSync(join(resultsDir, "summary.json"), "utf8"));
    ok(!after.worktreesKept.some((k) => k.name === "gone"), "the summary was rewritten past the failure");
    ok(after.worktreesKept.some((k) => k.path === wt.path), "the kept row is still recorded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a held-back leftover row is never handed to reclaim, while a worktree stay row is", async () => {
  const repo = repoIgnoringTarget();
  const dir = tmp();
  try {
    const { resultsDir, wt } = await keptTreeWithBuildDir(dir, repo);
    // A directory prune will not clear: no `.git` link and something inside it. git cannot
    // say whose bytes those are, so reclaim must not be asked either.
    const leftover = unlinkedTree({ repo, dir, resultsDir }, { name: "lost", branch: "swarm/lost", contents: ["leftover.txt"] });
    writeFinishedRun(resultsDir, [
      { name: "impl", branch: wt.branch, path: wt.path },
      { name: "lost", branch: "swarm/lost", path: leftover },
    ]);

    const calls = [];
    const r = await pruneDirect(dir, [], (path) => { calls.push(path); return { removed: [], bytes: 0 }; });
    equal(r.status, 1, r.stdout + r.stderr);
    equal(calls.length, 1, `only the worktree row is reclaimable: ${JSON.stringify(calls)}`);
    equal(calls[0], wt.path);
    ok(existsSync(join(leftover, "leftover.txt")), "the held-back directory and its file survive");
  } finally {
    dropSnapPrune({ dir, repo });
  }
});
