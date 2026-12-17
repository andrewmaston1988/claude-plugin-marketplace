import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runsKeyFor } from "../src/config.mjs";
import { makeGitOnlyPath, realTempDir, runEntry, snapshotState, writeFile } from "./helpers/hook-entry.mjs";

const eq = assert.equal;
const de = assert.deepEqual;

const FIXED_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_DATE: "2026-12-17T10:00:00Z",
  GIT_COMMITTER_DATE: "2026-12-17T10:00:00Z",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: FIXED_GIT_ENV, windowsHide: true }).trim();
}

function makePortRepo() {
  const dir = realTempDir("swarm-port-repo-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t.dev");
  git(dir, "config", "user.name", "Test");
  writeFileSync(join(dir, "base.txt"), "base\n", "utf8");
  git(dir, "add", "base.txt");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function setupLandedRun(repo, stateDir, { ported = true, dirty = false, launcher = "sess-1" } = {}) {
  const enc = runsKeyFor(repo);
  const runName = "r1";
  const runRel = `output/${enc}/${runName}`;
  const treeAbs = join(stateDir, "wt-a");
  const branch = "swarm/test-run/leaf-a";
  mkdirSync(dirname(treeAbs), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, treeAbs, "main");
  writeFileSync(join(treeAbs, "feat.txt"), "feature work\n", "utf8");
  git(treeAbs, "add", "feat.txt");
  git(treeAbs, "commit", "-q", "-m", "leaf feature");
  const leafSha = git(treeAbs, "rev-parse", "HEAD");
  if (dirty) writeFileSync(join(treeAbs, "dirty.txt"), "uncommitted\n", "utf8");

  git(repo, "checkout", "-q", "-B", "feature/port", "main");
  if (ported) git(repo, "cherry-pick", leafSha);

  writeFile(stateDir, `${runRel}/summary.json`, JSON.stringify({
    finished: "2026-12-17T10:00:00.000Z",
    worktreesKept: [{ id: "leaf-a", branch, path: treeAbs, repo }],
    tasks: [{ id: "leaf-a", state: "ok" }],
  }));
  writeFile(stateDir, `${runRel}/run.log`, `${JSON.stringify({
    event: "run-start",
    ts: "2026-12-17T09:50:00.000Z",
    repo,
    launcher,
  })}\n`);
  return { branch, treeAbs, runRel };
}

function maskText(text, stateDir, repoDir) {
  let s = text;
  for (const [val, tok] of [[stateDir, "<STATE>"], [repoDir, "<REPO>"], [runsKeyFor(repoDir), "<ENC>"]]) {
    const fwd = val.replace(/\\/g, "/");
    const esc = JSON.stringify(val).slice(1, -1);
    s = s.split(esc).join(tok).split(val).join(tok).split(fwd).join(tok);
  }
  return s.replace(/"at":"[^"]+"/g, '"at":"<ISO>"');
}

function maskState(state, stateDir, repoDir) {
  const out = {};
  for (const [k, v] of Object.entries(state)) {
    const mk = maskText(k, stateDir, repoDir);
    out[mk] = maskText(v, stateDir, repoDir);
  }
  return out;
}

function assertPortParity(name, specFn, setupOpts = null) {
  const nodeRepo = makePortRepo();
  const rustRepo = makePortRepo();
  const nodeState = realTempDir("swarm-pd-node-");
  const rustState = realTempDir("swarm-pd-rust-");
  try {
    if (setupOpts) {
      setupLandedRun(nodeRepo, nodeState, setupOpts);
      setupLandedRun(rustRepo, rustState, setupOpts);
    }
    const nRes = runEntry("node", { ...specFn(nodeRepo), stateDir: nodeState, cwd: nodeRepo });
    const rRes = runEntry("rust", { ...specFn(rustRepo), stateDir: rustState, cwd: rustRepo });
    const nOut = maskText(nRes.stdout, nodeState, nodeRepo);
    const rOut = maskText(rRes.stdout, rustState, rustRepo);
    eq(rRes.status, nRes.status, `${name}: exit code mismatch`);
    eq(rOut, nOut, `${name}: stdout mismatch`);
    de(
      maskState(snapshotState(rustState), rustState, rustRepo),
      maskState(snapshotState(nodeState), nodeState, nodeRepo),
      `${name}: state mismatch`,
    );
    return { node: nOut, rust: rOut };
  } finally {
    rmSync(nodeRepo, { recursive: true, force: true });
    rmSync(rustRepo, { recursive: true, force: true });
    rmSync(nodeState, { recursive: true, force: true });
    rmSync(rustState, { recursive: true, force: true });
  }
}

test("parity: port-nudge (ported, unlanded, dirty, non-port verb, PostToolUseFailure, guards)", () => {
  const { rust: portedOut } = assertPortParity(
    "ported-landed-run",
    (repo) => ({
      target: "hooks/port-nudge.mjs",
      event: "PostToolUse",
      stdin: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        session_id: "sess-1",
        cwd: repo,
        tool_input: { command: "git cherry-pick abc123" },
      }),
    }),
    { ported: true },
  );
  assert.match(portedOut, /is ported — all 1 branch landed/);

  assertPortParity(
    "unlanded-silent",
    (repo) => ({
      target: "hooks/port-nudge.mjs",
      event: "PostToolUse",
      stdin: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        session_id: "sess-1",
        cwd: repo,
        tool_input: { command: "git commit -m unrelated" },
      }),
    }),
    { ported: false },
  );

  assertPortParity(
    "dirty-blocked",
    (repo) => ({
      target: "hooks/port-nudge.mjs",
      event: "PostToolUse",
      stdin: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        session_id: "sess-1",
        cwd: repo,
        tool_input: { command: "git cherry-pick abc123" },
      }),
    }),
    { ported: true, dirty: true },
  );

  assertPortParity("non-port-verb-records-touched", (repo) => ({
    target: "hooks/port-nudge.mjs",
    event: "PostToolUse",
    stdin: JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      session_id: "sess-touch",
      cwd: repo,
      tool_input: { command: "git diff swarm/abc123/leaf-x" },
    }),
  }));

  assertPortParity("leaf-silent", (repo) => ({
    target: "hooks/port-nudge.mjs",
    event: "PostToolUse",
    env: { SWARM_LEAF: "1" },
    stdin: JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      session_id: "sess-1",
      cwd: repo,
      tool_input: { command: "git commit -m x" },
    }),
  }));

  const { rust: failOut } = assertPortParity(
    "post-tool-use-failure",
    (repo) => ({
      target: "hooks/port-nudge.mjs",
      event: "PostToolUseFailure",
      stdin: JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        tool_name: "PowerShell",
        session_id: "sess-1",
        cwd: repo,
        tool_input: { command: "git merge swarm/test-run/leaf-a" },
      }),
    }),
    { ported: true },
  );
  assert.match(failOut, /is ported/);
});

test("no-node: port-nudge runs with git-only PATH", () => {
  const repo = makePortRepo();
  const stateDir = realTempDir("swarm-port-nonode-");
  const gitOnly = makeGitOnlyPath();
  try {
    setupLandedRun(repo, stateDir, { ported: true });
    const r = runEntry("rust", {
      target: "hooks/port-nudge.mjs",
      event: "PostToolUse",
      stateDir,
      cwd: repo,
      env: { PATH: gitOnly.dir },
      stdin: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        session_id: "sess-1",
        cwd: repo,
        tool_input: { command: "git cherry-pick abc123" },
      }),
    });
    eq(r.status, 0);
    assert.match(r.stdout, /is ported/);
  } finally {
    gitOnly.cleanup();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
