// A forwarded prune must be able to prove a branch landed on the Windows requester's default
// branch: the service's clone never receives that branch, so the client pushes its tips for the
// one request and the service passes on only the commits it actually holds.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forward } from "../src/wsl/client.mjs";
import { writeWslRecord } from "../src/wsl-record.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { initPruneRepo, writeFinishedRun } from "./helpers/prune-fixture.mjs";
import { commitAll, gitOut, tmp } from "./helpers/cli-fixture.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";
import { cfgFor, fakeSpawn, writeToken } from "./helpers/wsl-client-fixture.mjs";
import { call, fixture, pushFixture } from "./helpers/wsl-exec-fixture.mjs";

const shaOf = (dir, rev = "HEAD") => gitOut(["rev-parse", rev], dir);

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

// A Windows-side clone whose default branch is `origin/master`, holding one commit.
function repoWithDefaultBranch() {
  const repo = mkdtempSync(join(tmpdir(), "swarm-prune-landed-"));
  git(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(join(repo, "a.txt"), "hello\n");
  commitAll(repo, "init");
  const sha = shaOf(repo);
  git(repo, ["update-ref", "refs/remotes/origin/master", sha]);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"]);
  return { repo, sha };
}

test("a forwarded prune pushes the requester's default-branch tips and names them in the request", async () => {
  const home = writeToken();
  const { repo, sha } = repoWithDefaultBranch();
  const runDir = mkdtempSync(join(tmpdir(), "swarm-prune-run-"));
  writeFileSync(join(runDir, "wsl.json"), JSON.stringify({
    host: hostId(), pathMap: [{ logical: repo.replace(/\\/g, "/"), physical: "/service/clone", head: sha, snapshot: null }],
  }));
  const events = [];
  let body;
  const fetchImpl = async (url) => {
    if (url.endsWith("/health")) return { ok: true, text: async () => "" };
    if (url.endsWith("/exec")) {
      events.push("exec");
      return { ok: true, body: (async function* () { yield Buffer.from(JSON.stringify({ exit: 0 }) + "\n"); })() };
    }
    if (url.endsWith("/runs")) return { ok: true, json: async () => ({ runs: [] }) };
    throw new Error("unexpected request " + url);
  };
  const remoteGit = async (args) => {
    events.push(args.at(-1).startsWith(":") ? "delete" : "push");
  };
  // The body is only readable once /exec is sent; capture it from the fetch instead.
  const fetchWithBody = async (url, init = {}) => {
    if (url.endsWith("/exec")) body = JSON.parse(init.body);
    return fetchImpl(url, init);
  };
  const errors = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("prune", [runDir], {
      cfg: cfgFor(7332), env: { ...process.env, SWARM_HOME: home },
      fetchImpl: fetchWithBody, remoteGit, spawnImpl, out: () => {}, err: (line) => errors.push(line),
    });
    equal(code, 0, errors.join("\n"));
    deepEqual(body.bases, [sha], "the default-branch tip travels as a landing base");
    equal(body.repos.length, 0, "prune still pushes no snapshots");
    deepEqual(events, ["push", "exec", "delete"], "the base ref is pushed before the request and dropped after it");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("without a readable record a forwarded prune sends no bases, so prune stays fail-closed", async () => {
  const home = writeToken();
  const runDir = mkdtempSync(join(tmpdir(), "swarm-prune-run-"));
  let body;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith("/health")) return { ok: true, text: async () => "" };
    if (url.endsWith("/exec")) {
      body = JSON.parse(init.body);
      return { ok: true, body: (async function* () { yield Buffer.from(JSON.stringify({ exit: 0 }) + "\n"); })() };
    }
    if (url.endsWith("/runs")) return { ok: true, json: async () => ({ runs: [] }) };
    throw new Error("unexpected request " + url);
  };
  const pushes = [];
  const errors = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("prune", [runDir], {
      cfg: cfgFor(7332), env: { ...process.env, SWARM_HOME: home },
      fetchImpl, remoteGit: async (...args) => pushes.push(args), spawnImpl, out: () => {}, err: (line) => errors.push(line),
    });
    equal(code, 0, errors.join("\n"));
    equal(body.bases, undefined);
    equal(pushes.length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("the service hands the engine only the bases its clones hold", async () => {
  const f = fixture();
  pushFixture(f);
  writeWslRecord(f.resultsDir, {
    host: hostId(),
    pathMap: [{ logical: f.logical, physical: f.clonePath, head: f.head, snapshot: null }],
  });
  let seen;
  const seams = { spawnEngine: async ({ env }) => { seen = env; return 0; } };
  const bogus = "b".repeat(40);
  try {
    const withHeld = await call(f, { cmd: "prune", argv: [f.requesterDir], stub: "", seams, bases: [f.head, bogus] });
    equal(withHeld.code, 0, JSON.stringify(withHeld.lines));
    deepEqual(JSON.parse(seen.SWARM_LANDED_BASES), [f.head], "a sha the clone does not hold is never forwarded");

    seen = undefined;
    const unheld = await call(f, { cmd: "prune", argv: [f.requesterDir], stub: "", seams, bases: [bogus] });
    equal(unheld.code, 0, JSON.stringify(unheld.lines));
    equal(seen.SWARM_LANDED_BASES, undefined, "no proof means no base");
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("prune proves a branch landed from the base the service passes, not a default branch it lacks", async () => {
  const repo = initPruneRepo();
  const dir = tmp();
  try {
    const resultsDir = join(dir, "out");
    mkdirSync(resultsDir, { recursive: true });
    const base = shaOf(repo);
    const wt = join(dir, "wt");
    git(repo, ["worktree", "add", "-q", "-b", "swarm/impl", wt, base]);
    writeFileSync(join(wt, "work.txt"), "work\n");
    commitAll(wt, "work");
    git(repo, ["merge", "--squash", "-q", "swarm/impl"]);
    commitAll(repo, "land");
    const landed = shaOf(repo);
    // The service clone's HEAD names a branch it never received, so candidateBases is empty —
    // the same shape a clone has after the requester's default branch was never pushed.
    git(repo, ["symbolic-ref", "HEAD", "refs/heads/unborn"]);
    writeFileSync(join(resultsDir, "manifest.json"), JSON.stringify({ resultsDir, cwd: repo, tasks: [] }));
    writeFinishedRun(resultsDir, [{ name: "impl", branch: "swarm/impl", path: wt }]);

    const before = await runCliInProcess(["prune", resultsDir, "--dry-run"], {
      cwd: dir, env: { SWARM_HOME: join(dir, "home") },
    });
    equal(before.status, 0, before.stdout + before.stderr);
    ok(/unmeasurable unlanded/.test(before.stdout + before.stderr), "without a base the squash landing is invisible");

    const after = await runCliInProcess(["prune", resultsDir, "--dry-run"], {
      cwd: dir, env: { SWARM_HOME: join(dir, "home"), SWARM_LANDED_BASES: JSON.stringify([landed]) },
    });
    equal(after.status, 0, after.stdout + after.stderr);
    ok(/would free/.test(after.stdout), after.stdout);
    ok(!/unmeasurable unlanded/.test(after.stdout + after.stderr), after.stdout + after.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
