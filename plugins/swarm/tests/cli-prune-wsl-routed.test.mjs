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

// A repo and one worktree that live at `localRoot` — the distro's files. The requester
// spells both under `root`, a path this host cannot stat, exactly as a Windows session
// sees a distro worktree. `unlanded` leaves a commit only the branch holds, so prune keeps
// the row; `buildDir` gives that kept tree an ignored `target/` for reclaim to free.
function distroFixture({ unlanded = false, buildDir = false } = {}) {
  const dir = tmp();
  const localRoot = join(dir, "distro");
  const repo = join(localRoot, "repo");
  mkdirSync(repo, { recursive: true });
  localGit(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(join(repo, "a.txt"), "hello\n");
  writeFileSync(join(repo, ".gitignore"), "target/\n");
  commitAll(repo, "init");
  const tree = join(localRoot, "tree");
  localGit(repo, ["worktree", "add", "-q", "-b", "swarm/impl", tree, "master"]);
  if (unlanded) {
    writeFileSync(join(tree, "work.txt"), "unlanded\n");
    commitAll(tree, "unlanded work");
  } else {
    localGit(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "merge", "-q", "swarm/impl"]);
  }
  if (buildDir) {
    mkdirSync(join(tree, "target", "debug"), { recursive: true });
    writeFileSync(join(tree, "target", "debug", "obj.o"), "x".repeat(4096));
  }
  const root = `/swarm-distro-${randomUUID()}`;
  return { dir, localRoot, repo, tree, resultsDir: join(dir, "out"), root, repoPath: `${root}/repo`, treePath: `${root}/tree` };
}

// The distro's view: wsl.exe calls are answered against the real files, and any path in
// the output is spelled back the way the requester recorded it.
function distroSpawn(f, { failRemove = false, failDu = false } = {}) {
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
    if (cmd === "du") {
      return failDu
        ? { status: 1, stdout: "", stderr: "du: cannot read directory" }
        : { status: 0, stdout: `${DU_BYTES}\t${mapped.at(-1)}\n`, stderr: "" };
    }
    // Reclaim removes build dirs where they live: the distro, never the requester's absent path.
    if (cmd === "rm") {
      try {
        rmSync(mapped.at(-1), { recursive: true, force: true });
        return { status: 0, stdout: "", stderr: "" };
      } catch (e) {
        return { status: 1, stdout: "", stderr: String(e?.message ?? e) };
      }
    }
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
async function pruneDirect(f, { failRemove = false, failDu = false, args = [] } = {}) {
  const cfgPath = join(f.dir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({
    worktreeBranchPrefix: "swarm/", treeRoot: join(f.dir, "home", "worktrees"), reclaimDirs: ["target"], minFreeMemMb: 0, valveFreeMemMb: 0,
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
      usage: "", _platform: "win32", _spawnSync: distroSpawn(f, { failRemove, failDu }),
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

test("Windows prune reclaims a kept WSL tree's build dir in its distro — dry run and live", async () => {
  const f = distroFixture({ unlanded: true, buildDir: true });
  try {
    writeRun(f);

    // Dry run: discovery and sizing ride the same distro as plan/execute, and nothing leaves.
    const dry = await pruneDirect(f, { args: ["--dry-run"] });
    equal(dry.status, 0, dry.stdout + dry.stderr);
    ok(/would reclaim 2\.00 GB from /.test(dry.stdout), `the dry run sizes the distro build dir: ${dry.stdout}${dry.stderr}`);
    ok(dry.stdout.includes(`${f.treePath}/target`), `the dry run names the distro path: ${dry.stdout}`);
    ok(existsSync(join(f.tree, "target", "debug", "obj.o")), "the dry run removes nothing in the distro");

    // Live: the unlanded row stays, its build dir is freed inside the distro (the host
    // cannot stat `f.treePath`, so a host-side reclaim would find nothing to remove).
    const live = await pruneDirect(f);
    equal(live.status, 1, live.stdout + live.stderr);
    ok(/reclaimed 2\.00 GB from /.test(live.stdout), `the live reclaim frees the distro build dir: ${live.stdout}${live.stderr}`);
    ok(live.stdout.includes(f.treePath), live.stdout);
    ok(!existsSync(join(f.tree, "target")), "the build dir is removed in the distro");
    ok(existsSync(join(f.tree, "work.txt")), "the kept work remains");
    ok(gitOut(["branch", "--list", "swarm/impl"], f.repo), "the unlanded branch remains");
  } finally {
    cleanup(f);
  }
});

// The distro still reclaims the dir; only its size is unknown. A failed `du` must survive
// into the preview and the live line as unknown, never as a reclamation of zero bytes.
test("a failed distro du reports an unknown reclaim size in preview and live output", async () => {
  const f = distroFixture({ unlanded: true, buildDir: true });
  try {
    writeRun(f);

    const dry = await pruneDirect(f, { failDu: true, args: ["--dry-run"] });
    equal(dry.status, 0, dry.stdout + dry.stderr);
    ok(/would reclaim size unavailable from /.test(dry.stdout), `the preview must not claim 0 B: ${dry.stdout}${dry.stderr}`);
    ok(!/would reclaim 0 B/.test(dry.stdout), dry.stdout);
    ok(dry.stdout.includes(`${f.treePath}/target`), `the preview still names the dir: ${dry.stdout}`);
    ok(existsSync(join(f.tree, "target", "debug", "obj.o")), "the dry run removes nothing");

    const live = await pruneDirect(f, { failDu: true });
    equal(live.status, 1, live.stdout + live.stderr);
    ok(/reclaimed size unavailable from /.test(live.stdout), `the live line must not claim 0 B: ${live.stdout}${live.stderr}`);
    ok(!/reclaimed 0 B/.test(live.stdout), live.stdout);
    ok(!existsSync(join(f.tree, "target")), "the build dir is still removed in the distro");
    ok(existsSync(join(f.tree, "work.txt")), "the kept work remains");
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
