import "./helpers/isolate-home.mjs";
// Black-box parity & safety suite for Stage 4C mutating commands: compact, stop, prune.
// Zero imports from ../src/, ../scripts/, or ../hooks/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { PLUGIN_ROOT, rustBinary } from "./helpers/rust-bin.mjs";

const NODE_CLI = join(PLUGIN_ROOT, "scripts", "swarm.mjs");
const USE_RUST = Boolean(process.env.SWARM_CLI_BIN && process.env.SWARM_CLI_BIN !== "node");

function runCli(args, { cwd, state, extraEnv = {} }) {
  const env = { ...process.env, SWARM_HOME: state, SWARM_IMPL_TRACE: "1", ...extraEnv };
  if (USE_RUST) {
    return spawnSync(
      rustBinary(),
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", state, ...args],
      { cwd, env, encoding: "utf8", windowsHide: true },
    );
  }
  return spawnSync(process.execPath, [NODE_CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
}

function makeGitRepo() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-4c-mut-")));
  const repo = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  writeFileSync(
    join(state, "config.json"),
    JSON.stringify({
      allowedRoots: [repo.replace(/\\/g, "/")],
      providers: { claude: { enabled: true }, ollama: { enabled: false } },
    }),
  );
  return { root, repo, state, git };
}

test("4C mutate suite imports no plugin internals", () => {
  const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
  assert.equal(self.match(/^\s*import\b.*["']\.\.\/(src|scripts|hooks)\//gm), null);
});

test("compact strips base64 images from .log and .log.gz, respects --dry-run, skips .ask.log and live runs", () => {
  const { root, repo, state } = makeGitRepo();
  try {
    const runDir = join(state, "output", "proj", "run-compact");
    const results = join(runDir, "results");
    mkdirSync(results, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      join(runDir, "run.log"),
      `${JSON.stringify({ ts: now, event: "run-start", total: 1 })}\n${JSON.stringify({ ts: now, event: "run-end", ok: true })}\n`,
    );
    writeFileSync(join(runDir, "summary.json"), JSON.stringify({ started: now, finished: now, tasks: [] }));

    const imgLine = JSON.stringify({ type: "image", source: { type: "base64", data: "QUFBQQ==" } }) + "\n";
    const plainLog = join(results, "a.log");
    const gzLog = join(results, "b.log.gz");
    const askLog = join(results, "a.ask.log");
    writeFileSync(plainLog, imgLine);
    writeFileSync(gzLog, gzipSync(imgLine));
    writeFileSync(askLog, imgLine);

    const dry = runCli(["compact", runDir, "--dry-run"], { cwd: repo, state });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /2 transcript\(s\)/);
    assert.equal(readFileSync(plainLog, "utf8"), imgLine, "--dry-run must not mutate .log");
    assert.equal(existsSync(gzLog), true, "--dry-run must keep .log.gz");
    if (USE_RUST) assert.match(dry.stderr, /swarm-impl: rust compact/);

    const real = runCli(["compact", runDir], { cwd: repo, state });
    assert.equal(real.status, 0, real.stderr);
    assert.match(readFileSync(plainLog, "utf8"), /\[stripped\]/);
    assert.equal(existsSync(gzLog), false, ".log.gz removed after compaction");
    assert.equal(existsSync(join(results, "b.log")), true, "compacted plain .log created");
    assert.equal(readFileSync(askLog, "utf8"), imgLine, "*.ask.log untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stop refuses finished runs and records dead-engine stop with summary", () => {
  const { root, repo, state } = makeGitRepo();
  try {
    const doneDir = join(state, "output", "proj", "run-done");
    mkdirSync(doneDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(doneDir, "summary.json"), JSON.stringify({ started: now, finished: now, tasks: [] }));
    const resDone = runCli(["stop", doneDir], { cwd: repo, state });
    assert.equal(resDone.status, 1);
    assert.match(resDone.stderr, /already finished/);
    if (USE_RUST) assert.match(resDone.stderr, /swarm-impl: rust stop/);

    const deadDir = join(state, "output", "proj", "run-dead");
    mkdirSync(join(deadDir, "results"), { recursive: true });
    const old = new Date(Date.now() - 300_000).toISOString();
    writeFileSync(
      join(deadDir, "run.log"),
      `${JSON.stringify({ ts: old, event: "run-start", total: 1 })}\n${JSON.stringify({ ts: old, event: "task-start", id: "a", model: "sonnet" })}\n`,
    );
    const resDead = runCli(["stop", deadDir], { cwd: repo, state });
    assert.equal(resDead.status, 0, resDead.stderr);
    assert.match(resDead.stdout, /Recorded run-stop/);
    const summary = JSON.parse(readFileSync(join(deadDir, "summary.json"), "utf8"));
    assert.equal(summary.stopped, true);
    assert.equal(summary.stopReason, "dead-engine");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prune previews with --dry-run, removes clean worktree+branch, and protects dirty worktrees", () => {
  const { root, repo, state, git } = makeGitRepo();
  try {
    const runDir = join(state, "output", "proj", "run-prune");
    mkdirSync(runDir, { recursive: true });
    const treeDir = join(state, ".worktrees", "proj", "run-prune", "leaf-a");
    mkdirSync(join(state, ".worktrees", "proj", "run-prune"), { recursive: true });
    const branch = "swarm/run-prune-leaf-a";
    git("worktree", "add", "-b", branch, treeDir, "HEAD");

    const now = new Date().toISOString();
    writeFileSync(
      join(runDir, "run.log"),
      `${JSON.stringify({ ts: now, event: "run-start", total: 1 })}\n${JSON.stringify({ ts: now, event: "run-end", ok: true })}\n`,
    );
    writeFileSync(
      join(runDir, "summary.json"),
      JSON.stringify({
        started: now,
        finished: now,
        tasks: [],
        worktreesKept: [{ name: "leaf-a", branch, path: treeDir, repo }],
      }),
    );

    // Dirty tree is kept by default
    writeFileSync(join(treeDir, "uncommitted.txt"), "wip\n");
    const dirtyRes = runCli(["prune", runDir], { cwd: repo, state });
    assert.equal(dirtyRes.status, 1);
    assert.equal(existsSync(treeDir), true, "dirty worktree must not be pruned");
    if (USE_RUST) assert.match(dirtyRes.stderr, /swarm-impl: rust prune/);

    // Clean it -> --dry-run keeps it, real prune removes it
    rmSync(join(treeDir, "uncommitted.txt"));
    const dryRes = runCli(["prune", runDir, "--dry-run"], { cwd: repo, state });
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.match(dryRes.stdout, /would free/);
    assert.equal(existsSync(treeDir), true, "--dry-run must not remove worktree");

    const realRes = runCli(["prune", runDir], { cwd: repo, state });
    assert.equal(realRes.status, 0, realRes.stderr);
    assert.match(realRes.stdout, /freed/);
    assert.equal(existsSync(treeDir), false, "clean worktree should be removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
