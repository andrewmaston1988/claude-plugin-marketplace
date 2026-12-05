import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureRepo } from "../src/wsl/capture.mjs";
import { buildSnapshot, ensureClone, ForeignClone, removeSnapshot, runGit, SnapshotApplyFailed, syncClone } from "../src/wsl/repos.mjs";

const identity = (p) => p;

function root() {
  return mkdtempSync(join(tmpdir(), "swarm-repos-"));
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function hasCommit(dir, sha) {
  return spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: dir }).status === 0;
}

function trustedDirs() {
  const r = spawnSync("git", ["config", "--global", "--get-all", "safe.directory"], { cwd: tmpdir(), encoding: "utf8" });
  return r.status === 0 ? r.stdout.split(/\r?\n/) : [];
}

function makeRepo(dir, files = {}, branch = "mine") {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "init"]);
  return dir;
}

function canon(dir) {
  return realpathSync.native(dir).replace(/\\/g, "/");
}

function branchOf(dir) {
  return git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

function clonedRepo(base, files) {
  const logical = canon(makeRepo(join(base, "repo"), files));
  const physical = ensureClone(logical, { cloneRoot: join(base, "clones"), toSource: identity });
  return { logical, physical, head: git(logical, ["rev-parse", "HEAD"]) };
}

function canCreateSymlink() {
  try {
    symlinkSync("target", join(root(), "probe"));
    return true;
  } catch (e) {
    if (e.code === "EPERM") return false;
    throw e;
  }
}

test("a missing clone is created on the requester's branch with the marker and remote", () => {
  const base = root();
  const logical = canon(makeRepo(join(base, "repo"), { "a.txt": "a\n" }));
  git(logical, ["branch", "other"]);
  const cloneRoot = join(base, "clones");
  const physical = ensureClone(logical, { cloneRoot, branch: "other", toSource: identity });
  equal(physical, join(cloneRoot, "repo"));
  equal(branchOf(physical), "other");
  equal(git(physical, ["config", "swarm.logicalRepo"]), logical);
  equal(git(physical, ["remote", "get-url", "swarm-logical"]), logical);
});

test("worktrees in the requester's spelling map onto the one clone of their main repo", () => {
  const base = root();
  const main = canon(makeRepo(join(base, "main"), { "a.txt": "a\n" }));
  const cloneRoot = join(base, "clones");
  // The service cannot read the requester's spelling; only toSource translates it.
  const toSource = (p) => (p.startsWith("REQ:") ? p.slice(4) : p);
  const worktree = (name, branch) => {
    const dir = join(base, name).replace(/\\/g, "/");
    git(main, ["worktree", "add", "-q", "-b", branch, dir]);
    writeFileSync(join(dir, "a.txt"), `${branch}\n`);
    git(dir, ["commit", "-qam", branch]);
    const gitFile = join(dir, ".git");
    const text = readFileSync(gitFile, "utf8");
    // git hides .git on Windows, and a hidden file cannot be opened for overwrite.
    rmSync(gitFile);
    writeFileSync(gitFile, text.replace("gitdir: ", "gitdir: REQ:"));
    return dir;
  };
  const first = worktree("wt-one", "one");
  const second = worktree("wt-two", "two");
  const physical = ensureClone(first, { cloneRoot, branch: "one", toSource });
  equal(physical, join(cloneRoot, "main"));
  equal(branchOf(physical), "one");
  equal(readFileSync(join(physical, "a.txt"), "utf8"), "one\n");
  equal(git(physical, ["config", "swarm.logicalRepo"]), `REQ:${main}`);
  equal(ensureClone(second, { cloneRoot, branch: "two", toSource }), physical);
  // The rewritten .git leaves the worktree unreadable here; its branch lives in the main repo.
  const head = git(main, ["rev-parse", "two"]);
  syncClone(physical, head);
  ok(hasCommit(physical, head));
});

test("an existing clone of the same repo keeps its checked-out branch", () => {
  const base = root();
  const logical = canon(makeRepo(join(base, "repo"), { "a.txt": "a\n" }));
  git(logical, ["branch", "other"]);
  const cloneRoot = join(base, "clones");
  mkdirSync(cloneRoot, { recursive: true });
  const physical = join(cloneRoot, "repo");
  git(cloneRoot, ["clone", "-q", logical, physical]);
  ensureClone(logical, { cloneRoot, branch: "other", toSource: identity });
  equal(branchOf(physical), "mine");
});

test("a different repo at the clone path is refused and leaves the clone and global trust alone", () => {
  const base = root();
  const first = canon(makeRepo(join(base, "a", "repo"), { "first.txt": "1\n" }));
  const other = canon(makeRepo(join(base, "b", "repo"), { "other.txt": "2\n" }));
  const cloneRoot = join(base, "clones");
  const physical = ensureClone(first, { cloneRoot, toSource: identity });
  const headBefore = git(physical, ["rev-parse", "HEAD"]);
  ok(trustedDirs().includes(first));
  throws(() => ensureClone(other, { cloneRoot, toSource: identity }), ForeignClone);
  ok(!trustedDirs().includes(other));
  equal(git(physical, ["rev-parse", "HEAD"]), headBefore);
  equal(branchOf(physical), "mine");
});

test("ensureClone and buildSnapshot skip LFS smudge", () => {
  const base = root();
  const logical = canon(makeRepo(join(base, "repo"), { "a.txt": "a\n" }));
  let cloneEnv;
  const cloneSpy = (args, opts) => {
    if (args[0] === "clone") cloneEnv = opts.env;
    return runGit(args, opts);
  };
  const physical = ensureClone(logical, { cloneRoot: join(base, "clones"), toSource: identity, git: cloneSpy });
  equal(cloneEnv?.GIT_LFS_SKIP_SMUDGE, "1");
  let worktreeEnv;
  const worktreeSpy = (args, opts) => {
    if (args[0] === "worktree") worktreeEnv = opts.env;
    return runGit(args, opts);
  };
  buildSnapshot(physical, git(logical, ["rev-parse", "HEAD"]), { diff: "", untracked: [] }, join(base, "snap", "tree"), { git: worktreeSpy });
  equal(worktreeEnv?.GIT_LFS_SKIP_SMUDGE, "1");
});

test("every git call names its working directory", () => {
  const base = root();
  const logical = canon(makeRepo(join(base, "repo"), { "a.txt": "a\n" }));
  const cloneRoot = join(base, "clones");
  const cwds = [];
  const spy = (args, opts) => {
    cwds.push(opts?.cwd);
    return runGit(args, opts);
  };
  ensureClone(logical, { cloneRoot, toSource: identity, git: spy });
  ensureClone(logical, { cloneRoot, toSource: identity, git: spy });
  ok(cwds.length > 0);
  ok(cwds.every((cwd) => typeof cwd === "string" && cwd.length > 0));
});

test("syncClone makes an unpushed logical commit available", () => {
  const base = root();
  const { logical, physical } = clonedRepo(base, { "a.txt": "a\n" });
  writeFileSync(join(logical, "b.txt"), "b\n");
  git(logical, ["add", "b.txt"]);
  git(logical, ["commit", "-q", "-m", "unpushed"]);
  const head = git(logical, ["rev-parse", "HEAD"]);
  equal(hasCommit(physical, head), false);
  syncClone(physical, head);
  equal(hasCommit(physical, head), true);
});

test("buildSnapshot holds the dirty edit and the untracked file", () => {
  const base = root();
  const logical = canon(makeRepo(join(base, "repo"), { "a.txt": "a\n" }));
  writeFileSync(join(logical, "a.txt"), "a edited\n");
  writeFileSync(join(logical, "new.txt"), "new\n");
  const captured = captureRepo(logical);
  const physical = ensureClone(logical, { cloneRoot: join(base, "clones"), toSource: identity });
  syncClone(physical, captured.head);
  const dir = join(base, "snap", "tree");
  buildSnapshot(physical, captured.head, captured.snapshot, dir);
  equal(readFileSync(join(dir, "a.txt"), "utf8"), "a edited\n");
  equal(readFileSync(join(dir, "new.txt"), "utf8"), "new\n");
});

test("buildSnapshot refuses a patch that does not apply and names the fix", () => {
  const base = root();
  const { physical, head } = clonedRepo(base, { "a.txt": "a\n" });
  const badSnapshot = {
    diff: Buffer.from("diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-nope\n+changed\n").toString("base64"),
    untracked: [],
  };
  const dir = join(base, "snap", "tree");
  throws(
    () => buildSnapshot(physical, head, badSnapshot, dir),
    (e) => e instanceof SnapshotApplyFailed && /a\.txt/.test(e.message) && e.message.includes("— commit or stash those changes on Windows, or retry the run"),
  );
  ok(!existsSync(dir));
});

test("buildSnapshot refuses an existing directory and leaves it intact", () => {
  const base = root();
  const { physical, head } = clonedRepo(base, { "a.txt": "a\n" });
  const dir = join(base, "snap", "tree");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "keep.txt"), "keep\n");
  throws(() => buildSnapshot(physical, head, { diff: "", untracked: [] }, dir), /already exists/);
  equal(readFileSync(join(dir, "keep.txt"), "utf8"), "keep\n");
});

test("removeSnapshot leaves a directory git does not list as a worktree", () => {
  const base = root();
  const { physical } = clonedRepo(base, { "a.txt": "a\n" });
  const dir = join(base, "elsewhere");
  mkdirSync(dir);
  writeFileSync(join(dir, "keep.txt"), "keep\n");
  throws(() => removeSnapshot(physical, dir), (e) => e.message.includes(dir));
  equal(readFileSync(join(dir, "keep.txt"), "utf8"), "keep\n");
});

test("removeSnapshot refuses the main worktree and leaves the clone intact", () => {
  const base = root();
  const { physical } = clonedRepo(base, { "a.txt": "a\n" });
  throws(() => removeSnapshot(physical, physical), (e) => e.message.includes(physical));
  equal(readFileSync(join(physical, "a.txt"), "utf8"), "a\n");
  equal(branchOf(physical), "mine");
});

test("an untracked entry that escapes the snapshot tree is refused", () => {
  const base = root();
  const { physical, head } = clonedRepo(base, { "a.txt": "a\n" });
  const snapshot = {
    diff: "",
    untracked: [{ path: "../escape.txt", mode: 0o100644, data: Buffer.from("x\n").toString("base64") }],
  };
  const dir = join(base, "snap", "tree");
  throws(
    () => buildSnapshot(physical, head, snapshot, dir),
    (e) => e instanceof SnapshotApplyFailed && e.message.endsWith("— remove or rename that file in your checkout"),
  );
  ok(!existsSync(join(base, "snap", "escape.txt")));
  ok(!existsSync(dir));
});

test("an untracked entry beneath a symlinked directory entry is refused", { skip: canCreateSymlink() ? false : "creating a symlink throws EPERM here" }, () => {
  const base = root();
  const { physical, head } = clonedRepo(base, { "a.txt": "a\n" });
  const outside = join(base, "outside");
  mkdirSync(outside);
  const snapshot = {
    diff: "",
    untracked: [
      { path: "link", mode: 0o120777, data: Buffer.from(outside).toString("base64") },
      { path: "link/x.txt", mode: 0o100644, data: Buffer.from("x\n").toString("base64") },
    ],
  };
  const dir = join(base, "snap", "tree");
  throws(() => buildSnapshot(physical, head, snapshot, dir), (e) => e instanceof SnapshotApplyFailed);
  ok(!existsSync(join(outside, "x.txt")));
  ok(!existsSync(dir));
});

test("an untracked symlink entry is recreated as a symlink, not a file", { skip: canCreateSymlink() ? false : "creating a symlink throws EPERM here" }, () => {
  const base = root();
  const { physical, head } = clonedRepo(base, { "a.txt": "a\n" });
  const snapshot = {
    diff: "",
    untracked: [{ path: "link", mode: 0o120777, data: Buffer.from("a.txt").toString("base64") }],
  };
  const dir = join(base, "snap", "tree");
  buildSnapshot(physical, head, snapshot, dir);
  ok(lstatSync(join(dir, "link")).isSymbolicLink());
  equal(readlinkSync(join(dir, "link")), "a.txt");
});
