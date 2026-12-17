import "./isolate-home.mjs";
import { equal } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { handleExec } from "../../src/wsl/exec.mjs";
import { captureRepo } from "../../src/wsl/capture.mjs";
import { ensureClone } from "../../src/wsl/repos.mjs";
import { hostId } from "../../src/wsl/paths.mjs";
import { AGY_VERSION_FILE as AGY_VERSION } from "../../src/wsl/lifecycle.mjs";
import { AGY_PENDING, PENDING_MARKER as PENDING } from "../../src/wsl/plugin-copy.mjs";
import { writeLauncher } from "./plugin-copy-fixture.mjs";
import { writeWslRecord } from "../../src/wsl-record.mjs";
import { serviceRunDir, serviceRunsRoot } from "../../src/wsl/run-dirs.mjs";
import { runScopeKey } from "../../src/worktree.mjs";

export const git = (cwd, args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

export const refOf = (dir, branch) => {
  const r = spawnSync("git", ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: dir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

export const same = (a, b) => realpathSync.native(a) === realpathSync.native(b);

// A Windows-spelled path needs no mapping in these tests: the temp dirs are already readable here.
export const toLocal = (p) => p;

// The distro copy's state files all come from the implementation, so a renamed one fails
// these fixtures instead of silently stopping to exercise it.
export { AGY_PENDING, AGY_VERSION, PENDING };

/** Deterministic stand-in for the detached in-distro fetch, injected through `handleExec`.
 * It publishes an executable launcher into the *destination* copy (never the fixture's
 * source tree, which the artifact exclusion strips) so the copy can be marked complete,
 * and records completion when the copy left an Antigravity request. */
export function stubStartFetch({ copy, identity }) {
  writeLauncher(join(copy, "bin", "swarm"));
  if (existsSync(join(copy, AGY_PENDING))) {
    writeFileSync(join(copy, AGY_VERSION), JSON.stringify({ identity, complete: true }));
  }
}

// A fetch that never lands: the copy stays pending and the service still serves forwarded work.
export function decliningStartFetch() {}

export function fixture({ allowedRoots } = {}) {
  const base = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-"));
  const logical = join(base, "repos", `app-${randomUUID().slice(0, 8)}`);
  mkdirSync(logical, { recursive: true });
  git(logical, ["init", "-q"]);
  git(logical, ["commit", "-q", "--allow-empty", "-m", "init"]);
  const head = git(logical, ["rev-parse", "HEAD"]);
  const branch = git(logical, ["symbolic-ref", "--short", "HEAD"]);

  const pluginRoot = join(base, ".claude", "plugins", "swarm");
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(join(pluginRoot, "package.json"), JSON.stringify({ version: randomUUID() }));
  const configPath = join(base, "swarm-home", "config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  process.env.SWARM_HOME = dirname(configPath);
  writeFileSync(configPath, JSON.stringify({
    allowedRoots: allowedRoots ?? [base],
    wsl: { distro: "test", cloneRoot: "~/clones" },
  }));

  for (const name of ["m.json", "manifest.json"]) {
    writeFileSync(join(logical, name), JSON.stringify({ tasks: [{ id: "one", prompt: "Test" }] }));
  }
  const logicalPath = logical.replace(/\\/g, "/");
  return {
    base, logical: logicalPath, head, branch, pluginRoot, configPath,
    clonePath: join(homedir(), "clones", basename(logical)),
    requesterDir: join(base, "run", "results"),
    resultsDir: serviceRunDir(join(base, "run", "results"), serviceRunsRoot()),
    repos: [{ logical: logicalPath, head, branch, snapshot: null, remote: { logical: logicalPath, name: basename(logical) } }],
  };
}

// A run dir whose run has finished: the state prune needs before the service touches a clone.
export function finishedRun(resultsDir) {
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, "run.log"), JSON.stringify({ ts: new Date().toISOString(), event: "run-start", tasks: [] }) + "\n");
  writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ finished: new Date().toISOString(), tasks: [] }));
}

// Seed a real clone by push. The HTTP wire is covered separately with the same refspec.
export function pushFixture(f, cloneRoot = join(homedir(), "clones")) {
  const repo = f.repos[0];
  const { snapshot } = captureRepo(f.logical, randomUUID());
  const physical = ensureClone(repo.remote, { cloneRoot, create: true });
  git(f.logical, ["push", "--quiet", physical, snapshot + ":" + snapshot]);
  f.repos = [{ ...repo, snapshot }];
}

// A fresh plugin version per call, so the plugin copy is never reused from an earlier stub. Every repo is
// cloned, since the inPlace seam answers false unless a test's seams override it.
// A prune of a dir that holds no run yet is given a finished one, unless the test says `live`.
export async function call(f, { cmd, argv = [], cwd = f.logical, sessionId = null, stub, seams = {}, version = randomUUID(), configPath = f.configPath, live = false, pushed = true, cloneRoot, bases }) {
  if (pushed && cmd === "run" && !seams.inPlace) pushFixture(f, cloneRoot);
  const runDir = cmd === "prune" && argv[0] ? serviceRunDir(argv[0], serviceRunsRoot()) : null;
  if (runDir && !live && !existsSync(join(runDir, "run.log"))) finishedRun(runDir);
  writeFileSync(join(f.pluginRoot, "scripts", "swarm.mjs"), stub);
  writeFileSync(join(f.pluginRoot, "package.json"), JSON.stringify({ version: randomUUID() }));
  const lines = [];
  const code = await handleExec(
    { cmd, argv, cwd, version, pluginRoot: f.pluginRoot, configPath, sessionId, repos: f.repos, ...(bases !== undefined && { bases }) },
    { emit: (l) => lines.push(l), toLocal, inPlace: () => false, _startFetch: stubStartFetch, ...seams }
  );
  return { code, lines };
}

export const text = (lines, s) => lines.filter((l) => l.s === s).map((l) => l.line);

// An ask against a run directory whose recorded clone holds an unpushed leaf commit.
export async function askFixture(stubTail) {
  const f = fixture();
  const first = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("ok");' });
  equal(first.code, 0, JSON.stringify(first.lines));
  const leaf = `swarm/${runScopeKey(f.resultsDir)}/leaf`;
  writeWslRecord(f.resultsDir, {
    host: hostId(),
    pathMap: [{ logical: f.logical, physical: f.clonePath, head: f.head, snapshot: null }],
    pushed: {},
    failures: [],
  });
  const stub = `
    import { spawnSync } from "node:child_process";
    import { mkdirSync, writeFileSync } from "node:fs";
    const run = (...args) => { const r = spawnSync("git", args, { encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); };
    const physical = process.cwd();
    run("checkout", "-q", "-B", ${JSON.stringify(leaf)}, ${JSON.stringify(f.head)});
    run("commit", "-q", "--allow-empty", "-m", "leaf work");
    mkdirSync(${JSON.stringify(join(f.resultsDir, "trees"))}, { recursive: true });
    writeFileSync(${JSON.stringify(join(f.resultsDir, "trees", "leaf.json"))}, JSON.stringify({ name: "leaf", path: physical, branch: ${JSON.stringify(leaf)}, repo: physical, state: "ready" }));
    ${stubTail}
  `;
  return { f, leaf, stub };
}
