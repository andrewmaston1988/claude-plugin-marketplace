import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, match, ok, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureRepo, collectLogicalRepos, logicalOf } from "../src/wsl/capture.mjs";
import { buildSnapshot, ensureClone, removeSnapshot } from "../src/wsl/repos.mjs";

function root() {
  return mkdtempSync(join(tmpdir(), "swarm-capture-"));
}

function git(cwd, args, encoding = "utf8") {
  const r = spawnSync("git", args, { cwd, encoding });
  if (r.error || r.status !== 0) throw new Error("git " + args.join(" ") + ": " + (r.error?.message ?? r.stderr));
  return r.stdout;
}

function makeRepo(dir, files = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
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

test("a clean tree points the snapshot ref at HEAD instead of an empty snapshot commit", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "a\n" });
  const head = git(repo, ["rev-parse", "HEAD"]).trim();
  const status = git(repo, ["--no-optional-locks", "status", "--porcelain"]);
  const { snapshot } = captureRepo(repo, "run-clean");
  equal(snapshot, "refs/swarm/snapshot/run-clean");
  equal(git(repo, ["rev-parse", snapshot]).trim(), head,
    "a tree equal to HEAD's must be captured as HEAD itself, never an empty commit on top of it");
  deepEqual(git(repo, ["for-each-ref", "--format=%(refname)", "refs/swarm/snapshot"]).trim().split(/\r?\n/), [snapshot]);
  equal(git(repo, ["--no-optional-locks", "status", "--porcelain"]), status);
});

test("a snapshot carries a tracked file's uncommitted edit and omits an untracked file", () => {
  const repo = makeRepo(join(root(), "repo"), { "tracked.txt": "original\n" });
  writeFileSync(join(repo, "tracked.txt"), "edited\n");
  writeFileSync(join(repo, "other-session.txt"), "not mine\n");
  const { snapshot } = captureRepo(repo, "run-untracked");
  equal(git(repo, ["cat-file", "blob", `${snapshot}:tracked.txt`]), "edited\n",
    "a tracked file's uncommitted edit must ride along in the snapshot");
  equal(git(repo, ["ls-tree", "--name-only", snapshot, "other-session.txt"]), "",
    "an untracked file from another session must not be swept into the snapshot");
});

test("metadata-only capture creates no snapshot ref", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "a\n" });
  writeFileSync(join(repo, "a.txt"), "edited\n");
  equal(captureRepo(repo, null).snapshot, null);
  equal(git(repo, ["for-each-ref", "refs/swarm/snapshot"]), "");
});

test("snapshot captures the working tree and leaves the requester index and files untouched", () => {
  const repo = makeRepo(join(root(), "repo"), {
    "tracked.txt": "original\n", "deleted.txt": "remove me\n", "script.sh": "old\n", ".gitignore": "*.log\n",
    "blob.bin": Buffer.from([1, 2, 3]),
  });
  git(repo, ["update-index", "--chmod=+x", "script.sh"]);
  git(repo, ["commit", "-qm", "make script executable"]);
  if (process.platform !== "win32") chmodSync(join(repo, "script.sh"), 0o755);
  writeFileSync(join(repo, "tracked.txt"), "staged\n");
  git(repo, ["add", "tracked.txt"]);
  unlinkSync(join(repo, "deleted.txt"));
  const files = {
    "tracked.txt": Buffer.from("working copy\n"),
    "new.txt": Buffer.from("new file\n"),
    "blob.bin": Buffer.from([0, 9, 255, 13]),
    "script.sh": Buffer.from("#!/bin/sh\nexit 0\n"),
    "ignored.log": Buffer.from("ignored\n"),
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(repo, name), bytes);
  const indexPath = join(repo, ".git", "index");
  const originalIndex = readFileSync(indexPath);
  const originalHead = git(repo, ["rev-parse", "HEAD"]).trim();
  const originalBranch = git(repo, ["symbolic-ref", "HEAD"]);
  const originalStatus = git(repo, ["--no-optional-locks", "status", "--porcelain"]);

  const { head, snapshot } = captureRepo(repo, "run-tree");
  equal(snapshot, "refs/swarm/snapshot/run-tree");
  equal(head, originalHead);
  equal(git(repo, ["rev-parse", `${snapshot}^`]).trim(), originalHead);
  equal(git(repo, ["rev-parse", "HEAD"]).trim(), originalHead);
  equal(git(repo, ["symbolic-ref", "HEAD"]), originalBranch);
  deepEqual(readFileSync(indexPath), originalIndex, "requester index bytes changed");
  equal(git(repo, ["--no-optional-locks", "status", "--porcelain"]), originalStatus);
  for (const [name, bytes] of Object.entries(files)) deepEqual(readFileSync(join(repo, name)), bytes);
  equal(existsSync(join(repo, "deleted.txt")), false);

  deepEqual(git(repo, ["ls-tree", "--name-only", snapshot]).trim().split(/\r?\n/),
    [".gitignore", "blob.bin", "script.sh", "tracked.txt"]);
  for (const name of ["blob.bin", "script.sh", "tracked.txt"]) {
    deepEqual(git(repo, ["cat-file", "blob", `${snapshot}:${name}`], "buffer"), files[name]);
  }
  match(git(repo, ["ls-tree", snapshot, "script.sh"]), /^100755 blob /);
});

test("a clean snapshot checked out through the service clone is the requester's HEAD itself", () => {
  const base = root();
  const repo = makeRepo(join(base, "requester"), { "tracked.txt": "original\n" });
  git(repo, ["commit", "-qm", "second", "--allow-empty"]);
  const physical = ensureClone({ logical: repo, name: "requester" }, { cloneRoot: join(base, "clones"), create: true });
  const { head, snapshot } = captureRepo(repo, "run-clean-push");
  equal(git(repo, ["rev-parse", snapshot]).trim(), head);
  git(repo, ["push", "--quiet", physical, snapshot + ":" + snapshot]);
  const dir = join(base, "worktree");
  equal(buildSnapshot(physical, head, snapshot, dir), dir);
  equal(readFileSync(join(dir, "tracked.txt"), "utf8"), "original\n");
  equal(git(dir, ["rev-parse", "HEAD"]).trim(), head);
  removeSnapshot(physical, dir);
  ok(!existsSync(dir));
});

test("service clone checks out a pushed snapshot ref detached", () => {
  const base = root();
  const repo = makeRepo(join(base, "requester"), { "tracked.txt": "old\n", "new.txt": "old\n" });
  const physical = ensureClone({ logical: repo, name: "requester" }, { cloneRoot: join(base, "clones"), create: true });
  writeFileSync(join(repo, "tracked.txt"), "edited\n");
  writeFileSync(join(repo, "new.txt"), "new\n");
  const { head, snapshot } = captureRepo(repo, "run-fetch");
  git(repo, ["push", "--quiet", physical, snapshot + ":" + snapshot]);
  const dir = join(base, "worktree");
  throws(() => buildSnapshot(physical, head, "refs/swarm/snapshot/missing", dir), /rev-parse/);
  equal(existsSync(dir), false);
  equal(buildSnapshot(physical, head, snapshot, dir), dir);
  equal(readFileSync(join(dir, "tracked.txt"), "utf8"), "edited\n");
  equal(readFileSync(join(dir, "new.txt"), "utf8"), "new\n");
  equal(git(dir, ["rev-parse", "HEAD"]), git(repo, ["rev-parse", snapshot]));
  equal(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "HEAD");
  removeSnapshot(physical, dir);
  ok(!existsSync(dir));
});

test("a detached HEAD captures branch null", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "a\n" });
  git(repo, ["checkout", "-q", "--detach"]);
  equal(captureRepo(repo, null).branch, null);
});

test("logical path uses forward slashes", () => {
  const repo = makeRepo(join(root(), "repo"));
  equal(captureRepo(repo, null).logical, canon(repo));
});

test("a manifest whose cwd is another repo captures only that repo, not the dispatching one", () => {
  const base = root();
  const a = makeRepo(join(base, "repoA"));
  const bDir = join(base, "repoB");
  makeRepo(bDir, { "sweep.json": JSON.stringify({ cwd: bDir, tasks: [{ id: "t", prompt: "x" }] }) + "\n" });
  deepEqual(collectLogicalRepos(join(bDir, "sweep.json"), null, a), [canon(bDir)]);
});

test("a distro toplevel under /mnt is keyed by its Windows spelling; other Linux paths stay", () => {
  equal(logicalOf("/mnt/c/code/x"), "C:/code/x");
  equal(logicalOf("/home/ubuntu/code/x"), "/home/ubuntu/code/x");
  equal(logicalOf("C:/code/x"), "C:/code/x");
});

test("collectLogicalRepos finds task and child-manifest repos after args substitution", () => {
  const base = root();
  const a = makeRepo(join(base, "repoA"));
  const b = makeRepo(join(base, "repoB"));
  const c = makeRepo(join(base, "repoC"));
  writeFileSync(join(base, "parent.json"), JSON.stringify({
    cwd: "repoA",
    tasks: [
      { id: "a", prompt: "{{args.topic}}" },
      { id: "b", prompt: "x", cwd: "../repoB" },
      { id: "m", manifest: "../child.json" },
    ],
  }));
  writeFileSync(join(base, "child.json"), JSON.stringify({
    tasks: [{ id: "c", prompt: "{{args.topic}}", cwd: "../repoC" }],
  }));
  deepEqual(collectLogicalRepos(join(base, "parent.json"), { topic: "x" }, base), [canon(a), canon(b), canon(c)]);
});

test("a tracked symlink edit is stored as a Git symlink with the new link target", (t) => {
  const base = root();
  const repo = makeRepo(join(base, "repo"), { "a.txt": "a\n" });
  const link = join(repo, "link.txt");
  writeFileSync(join(base, "outside.txt"), "target contents\n");
  try {
    symlinkSync("../outside.txt", link, "file");
  } catch (e) {
    if (process.platform === "win32" && e.code === "EPERM") return t.skip("creating symlinks requires Windows privileges");
    throw e;
  }
  git(repo, ["config", "core.symlinks", "true"]);
  git(repo, ["add", "link.txt"]);
  git(repo, ["commit", "-qm", "track symlink"]);
  writeFileSync(join(base, "outside2.txt"), "other contents\n");
  unlinkSync(link);
  symlinkSync("../outside2.txt", link, "file");
  const { snapshot } = captureRepo(repo, "run-symlink");
  match(git(repo, ["ls-tree", snapshot, "link.txt"]), /^120000 blob /);
  equal(git(repo, ["cat-file", "blob", `${snapshot}:link.txt`]), "../outside2.txt");
});

test("a CRLF working copy captures the normalized blob", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "one\ntwo\nthree\n" });
  git(repo, ["config", "core.autocrlf", "true"]);
  writeFileSync(join(repo, "a.txt"), "one\r\nTWO\r\nthree\r\n");
  const { snapshot } = captureRepo(repo, "run-crlf");
  equal(git(repo, ["cat-file", "blob", `${snapshot}:a.txt`]), "one\nTWO\nthree\n");
});

test("a registry-saved parent resolves its child manifest against its own directory", () => {
  const base = root();
  const b = makeRepo(join(base, "repoB"));
  const c = makeRepo(join(base, "repoC"));
  mkdirSync(join(base, "sub"));
  writeFileSync(join(base, "sub", "parent.json"), JSON.stringify({ tasks: [{ id: "m", manifest: "child.json" }] }));
  writeFileSync(join(base, "child.json"), JSON.stringify({ tasks: [{ id: "b", prompt: "x", cwd: b }] }));
  writeFileSync(join(base, "sub", "child.json"), JSON.stringify({ tasks: [{ id: "c", prompt: "x", cwd: c }] }));
  const parent = join(base, "sub", "parent.json");
  deepEqual(collectLogicalRepos(parent, null, base), [canon(b)]);
  deepEqual(collectLogicalRepos(parent, null, base, { fromRegistry: true }), [canon(c)]);
});
