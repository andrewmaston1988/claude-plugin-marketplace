// A mirrored WSL run is pruned from Windows against paths only the distro can see. Plan,
// execute and the summary rewrite must all ask that same distro: a local execute removes
// an absent Windows path, the local existence check calls it gone, and the worktree and
// branch survive while the report claims freed space.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync as realSpawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cmdPrune } from "../scripts/cmd-prune.mjs";
import { setSink } from "../src/ui.mjs";
import { commitAll, gitOut, tmp } from "./helpers/cli-fixture.mjs";
import { writeFinishedRun } from "./helpers/prune-fixture.mjs";

const DISTRO = "ubuntu";
const DU_BYTES = 2 * 1024 ** 3;

const localGit = (cwd, args) => {
  const r = realSpawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// A repo and one clean, landed worktree that live at `localRoot` — the distro's files.
// The requester spells both under `root`, a path this host cannot stat, exactly as a
// Windows session sees a distro worktree.
function distroFixture() {
  const dir = tmp();
  const localRoot = join(dir, "distro");
  const repo = join(localRoot, "repo");
  mkdirSync(repo, { recursive: true });
  localGit(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(join(repo, "a.txt"), "hello\n");
  commitAll(repo, "init");
  const tree = join(localRoot, "tree");
  localGit(repo, ["worktree", "add", "-q", "-b", "swarm/impl", tree, "master"]);
  localGit(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "merge", "-q", "swarm/impl"]);
  const root = `/swarm-distro-${randomUUID()}`;
  return { dir, localRoot, repo, tree, resultsDir: join(dir, "out"), root, repoPath: `${root}/repo`, treePath: `${root}/tree` };
}

// The distro's view: wsl.exe calls are answered against the real files, and any path in
// the output is spelled back the way the requester recorded it.
function distroSpawn(f, { failRemove = false } = {}) {
  const toLocal = (arg) => (typeof arg === "string" && arg.startsWith(f.root) ? join(f.localRoot, arg.slice(f.root.length)) : arg);
  const posixLocal = f.localRoot.replaceAll("\\", "/");
  const toDistro = (text) => String(text ?? "").replaceAll(posixLocal, f.root).replaceAll(f.localRoot, f.root);
  return (command, args, opts = {}) => {
    if (command !== "wsl.exe") return realSpawnSync(command, args, opts);
    const sep = args.indexOf("--");
    if (args[0] !== "-d" || args[1] !== DISTRO || sep === -1) {
      return { status: null, stdout: "", stderr: "not a distro call" };
    }
    const [cmd, ...rest] = args.slice(sep + 1);
    const mapped = rest.map(toLocal);
    if (cmd === "test") return { status: existsSync(mapped.at(-1)) ? 0 : 1, stdout: "", stderr: "" };
    if (cmd === "du") return { status: 0, stdout: `${DU_BYTES}\t${mapped.at(-1)}\n`, stderr: "" };
    if (cmd !== "git") return { status: 1, stdout: "", stderr: `unexpected distro command ${cmd}` };
    if (failRemove && mapped.includes("remove")) return { status: 1, stdout: "", stderr: "worktree is locked" };
    const r = realSpawnSync("git", mapped, { ...opts, encoding: "utf8", windowsHide: true });
    return { status: r.status, stdout: toDistro(r.stdout), stderr: toDistro(r.stderr) };
  };
}

function writeRun(f) {
  writeFinishedRun(f.resultsDir, [{ name: "impl", branch: "swarm/impl", path: f.treePath, repo: f.repoPath }]);
  writeFileSync(join(f.resultsDir, "wsl.json"), JSON.stringify({ host: `wsl:${DISTRO}`, pathMap: [] }));
}

// cmd-prune's platform and spawn are seams a Linux host uses to stand in for Windows and
// its distro; swarm.mjs passes neither, so the CLI keeps its own.
async function pruneDirect(f, { failRemove = false, args = [] } = {}) {
  const cfgPath = join(f.dir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({
    worktreeBranchPrefix: "swarm/", treeRoot: join(f.dir, "home", "worktrees"), minFreeMemMb: 0, valveFreeMemMb: 0,
  }));
  const prev = process.env.SWARM_CONFIG;
  process.env.SWARM_CONFIG = cfgPath;
  let stdout = "", stderr = "";
  const restore = setSink({
    stdout: { write: (s) => { stdout += s; return true; } },
    stderr: { write: (s) => { stderr += s; return true; } },
  });
  try {
    const status = await cmdPrune([f.resultsDir, ...args], {
      usage: "", _platform: "win32", _spawnSync: distroSpawn(f, { failRemove }),
    });
    return { status, stdout, stderr };
  } finally {
    restore();
    if (prev === undefined) delete process.env.SWARM_CONFIG;
    else process.env.SWARM_CONFIG = prev;
  }
}

const cleanup = (f) => rmSync(f.dir, { recursive: true, force: true });

test("Windows prune removes a mirrored WSL worktree in its distro, frees its distro-measured bytes, and drops it from the summary", async () => {
  const f = distroFixture();
  try {
    writeRun(f);
    const r = await pruneDirect(f);

    equal(r.status, 0, r.stdout + r.stderr);
    ok(/freed 2\.00 GB across 1 worktree/.test(r.stdout), `the report uses the distro's bytes: ${r.stdout}${r.stderr}`);
    ok(!existsSync(f.tree), "the worktree is removed in the distro");
    equal(gitOut(["branch", "--list", "swarm/impl"], f.repo), "", "the branch is removed in the distro");
    const summary = JSON.parse(readFileSync(join(f.resultsDir, "summary.json"), "utf8"));
    deepEqual(summary.worktreesKept, [], "the summary no longer names a surviving worktree");
  } finally {
    cleanup(f);
  }
});

test("a distro that refuses the removal keeps the row and never reports freed space", async () => {
  const f = distroFixture();
  try {
    writeRun(f);
    const r = await pruneDirect(f, { failRemove: true });

    equal(r.status, 1, r.stdout + r.stderr);
    ok(!/freed/.test(r.stdout), `a refused removal must not report freed space: ${r.stdout}`);
    ok(/refused to remove/.test(r.stderr), r.stderr);
    ok(existsSync(f.tree), "the worktree survives in the distro");
    ok(gitOut(["branch", "--list", "swarm/impl"], f.repo), "the branch survives in the distro");
    const summary = JSON.parse(readFileSync(join(f.resultsDir, "summary.json"), "utf8"));
    equal(summary.worktreesKept.length, 1, "the summary still names the surviving worktree");
  } finally {
    cleanup(f);
  }
});
