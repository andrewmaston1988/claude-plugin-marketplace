// A run dispatched from a temporary worktree outlives it: once that tree is removed
// the manifest's cwd resolves to nothing, and prune used to report "nothing to prune"
// while git still registered every leaf tree (scout, 2026-09-24). The trees
// themselves still know their repo.
import "./helpers/isolate-home.mjs";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { runCliInProcess } from "./helpers/cli.mjs";
import { treeDirFor } from "../src/worktree.mjs";

const git = (args, cwd) => spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

test("prune finds a run's leaf trees when the manifest's cwd worktree is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-prune-orphan-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-q", "-b", "master"], repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(["add", "."], repo);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], repo);
  try {
    const base = join(root, "staging-base");
    git(["worktree", "add", "-q", "--detach", base], repo);
    const resultsDir = join(root, "run-1");
    mkdirSync(resultsDir);
    const leaf = treeDirFor(resultsDir, "impl", { treeRoot: join(root, "home", ".worktrees") });
    git(["worktree", "add", "-q", "-b", "swarm/x/impl", leaf], repo);
    writeFileSync(join(resultsDir, "manifest.json"), JSON.stringify({ cwd: base, tasks: [{ id: "impl" }] }));
    writeFileSync(join(resultsDir, "run.log"), JSON.stringify({ ts: new Date().toISOString(), event: "run-start" }) + "\n");
    writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ started: new Date().toISOString(), finished: new Date().toISOString(), tasks: [], blocked: [], worktreesKept: [], totalTokens: null }));
    git(["worktree", "remove", "--force", base], repo);

    const dry = await runCliInProcess(["prune", resultsDir, "--dry-run"], { cwd: root, env: { SWARM_HOME: join(root, "home") } });
    equal(dry.status, 0, dry.stdout + dry.stderr);
    ok(dry.stdout.includes("swarm/x/impl"), dry.stdout);

    const real = await runCliInProcess(["prune", resultsDir], { cwd: root, env: { SWARM_HOME: join(root, "home") } });
    equal(real.status, 0, real.stdout + real.stderr);
    ok(!existsSync(leaf), "the leaf tree is removed");
    const registered = git(["worktree", "list"], repo).stdout.split(/\r?\n/).filter((line) => line.startsWith("worktree ")).map((line) => resolve(line.slice("worktree ".length).trim()));
    ok(!registered.includes(resolve(leaf)), "the resolved tree path is unregistered from git");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
