// Reclaim unit tests: a real repo, a real worktree, and a real `git ls-files` listing.
// The point of the module is that it deletes only what git itself reports as ignored, so
// every row here is about what git says, not a mock of it.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { reclaimTree } from "../src/reclaim.mjs";
import { commitAll, gitOut, tmp } from "./helpers/cli-fixture.mjs";

const IGNORED = ["target/\n", "node_modules/\n", "dist/\n", ".env\n", "srctarget/\n", "target-old/\n"].join("");
const bytesOf = (n) => "x".repeat(n);

function write(rel, content, root) {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

// A repo whose ignore list is the fixture's whole vocabulary, with one commit so a worktree
// can be cut from it.
function ignoredRepo(extraIgnore = "") {
  const repo = tmp();
  writeFileSync(join(repo, ".gitignore"), IGNORED + extraIgnore);
  commitAll(repo, "ignore");
  return repo;
}

// Every tree lives INSIDE the repo, so a tree whose `.git` link is gone still has an
// enclosing repo for git to answer from, and cleanup is one rm.
function worktree(repo, name) {
  const path = join(repo, "trees", name);
  mkdirSync(join(path, ".."), { recursive: true });
  const r = spawnSync("git", ["worktree", "add", "-q", "-b", `swarm/${name}`, path, "HEAD"], { cwd: repo, encoding: "utf8", windowsHide: true });
  equal(r.status, 0, r.stderr);
  return path;
}

test("reclaimTree removes a top-level target/ through the default git runner and reports its bytes", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t1");
    write("target/debug/obj.o", bytesOf(2048), tree);
    write("target/nested.bin", bytesOf(1024), tree);
    const result = reclaimTree(tree, ["target"]);
    deepEqual(result.removed.map((e) => e.path), [join(tree, "target")]);
    equal(result.bytes, 3072, "the deleted bytes are measured before the rm");
    ok(!existsSync(join(tree, "target")), "target/ is gone");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a listed ignored dir nested at any depth is removed", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t2");
    write("pkg/a/node_modules/dep/index.js", bytesOf(64), tree);
    const result = reclaimTree(tree, ["node_modules"]);
    deepEqual(result.removed.map((e) => e.path), [join(tree, "pkg", "a", "node_modules")]);
    ok(!existsSync(join(tree, "pkg", "a", "node_modules")), "the nested node_modules is gone");
    ok(existsSync(join(tree, "pkg", "a")), "its parent survives");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an ignored dir holding a tracked file keeps the tracked file and every other file in it", () => {
  const repo = tmp();
  try {
    writeFileSync(join(repo, ".gitignore"), "target/\n");
    write("target/keep.txt", "tracked\n", repo);
    spawnSync("git", ["add", "-f", ".gitignore", "target/keep.txt"], { cwd: repo, windowsHide: true });
    commitAll(repo, "tracked file inside target");
    const tree = worktree(repo, "t3");
    write("target/junk.o", bytesOf(32), tree);
    const result = reclaimTree(tree, ["target"]);
    deepEqual(result.removed, [], "git lists a dir holding tracked content file-by-file, never as a dir");
    equal(readFileSync(join(tree, "target", "keep.txt"), "utf8"), "tracked\n", "the tracked file survives");
    ok(existsSync(join(tree, "target", "junk.o")), "a dir holding tracked content is left whole");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("committed file, uncommitted edit and untracked non-ignored file all survive; git state is unchanged", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t4");
    writeFileSync(join(tree, "a.txt"), "edited\n");
    writeFileSync(join(tree, "scratch.txt"), "scratch\n");
    write("target/blob.bin", bytesOf(128), tree);
    const statusBefore = gitOut(["status", "--porcelain", "--untracked-files=all"], tree);
    const diffBefore = gitOut(["diff"], tree);
    reclaimTree(tree, ["target"]);
    ok(!existsSync(join(tree, "target")), "the ignored build dir is still reclaimed");
    equal(gitOut(["status", "--porcelain", "--untracked-files=all"], tree), statusBefore, "git status is byte-identical");
    equal(gitOut(["diff"], tree), diffBefore, "git diff is byte-identical");
    equal(readFileSync(join(tree, "a.txt"), "utf8"), "edited\n", "the uncommitted edit survives");
    ok(existsSync(join(tree, "scratch.txt")), "the untracked file survives");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("ignored entries not on the list survive, and so do dirs whose name merely contains a listed one", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t5");
    write(".env", "SECRET=1\n", tree);
    write("dist/bundle.js", bytesOf(16), tree);
    write("srctarget/x", bytesOf(16), tree);
    write("target-old/x", bytesOf(16), tree);
    const result = reclaimTree(tree, ["target"]);
    deepEqual(result.removed, [], "nothing named on the list is present");
    for (const survivor of [".env", "dist/bundle.js", "srctarget/x", "target-old/x"]) {
      ok(existsSync(join(tree, survivor)), `${survivor} survives`);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a link inside a reclaimed dir is removed without following it", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t6");
    const outside = join(repo, "outside-link-target");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "big.bin"), bytesOf(4096));
    mkdirSync(join(tree, "node_modules"), { recursive: true });
    symlinkSync(outside, join(tree, "node_modules", "link"), process.platform === "win32" ? "junction" : "dir");
    reclaimTree(tree, ["node_modules"]);
    ok(!existsSync(join(tree, "node_modules")), "node_modules is gone");
    ok(existsSync(join(outside, "big.bin")), "the link's target is intact");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// Windows lists a junction as a DIRECTORY entry (`target/`), so git's own listing makes it a
// candidate; rmSync then unlinks the junction and never touches its target. A POSIX symlink is
// listed as a file, with no trailing `/`, so the filter skips it and the link stays.
test("a top-level target that is a junction is reclaimed on Windows with its target intact", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t7");
    const outside = join(repo, "outside-junction-target");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "big.bin"), bytesOf(4096));
    symlinkSync(outside, join(tree, "target"), process.platform === "win32" ? "junction" : "dir");
    const result = reclaimTree(tree, ["target"]);
    ok(existsSync(join(outside, "big.bin")), "the link's target is never followed");
    if (process.platform === "win32") {
      equal(result.removed.length, 1, "git lists the junction as target/, so it is reclaimed");
      ok(!existsSync(join(tree, "target")), "the junction itself is gone");
    } else {
      deepEqual(result.removed, [], "a symlink is listed as a file, not an ignored dir");
      ok(existsSync(join(tree, "target")), "the symlink stays on a host that lists it as a file");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a directory that is not its own worktree root is skipped and nothing is removed", () => {
  const repo = ignoredRepo();
  try {
    // Inside the repo: once its `.git` link is gone, git answers from the enclosing repo —
    // the field case whose ignore list belongs to that repo, not to this tree.
    const tree = worktree(repo, "t8");
    write("target/blob.bin", bytesOf(128), tree);
    rmSync(join(tree, ".git"), { force: true });
    const result = reclaimTree(tree, ["target"]);
    deepEqual(result, { removed: [], bytes: 0, skipped: "not a worktree root" });
    ok(existsSync(join(tree, "target", "blob.bin")), "nothing in an unlinked tree is removed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an injected listing that names a path outside the tree is refused", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t9");
    // The path the injected listing names, spelled as the tree resolves `../`: its sibling.
    const outside = resolve(tree, "..", "outside-listing-target");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.bin"), bytesOf(64));
    write("target/blob.bin", bytesOf(32), tree);
    const treePath = resolve(tree);
    const injected = (args) => args[0] === "rev-parse"
      ? { status: 0, stdout: treePath, stderr: "" }
      : { status: 0, stdout: `../outside-listing-target/\0target/\0`, stderr: "" };
    const result = reclaimTree(tree, ["target", "outside-listing-target"], { _git: injected });
    deepEqual(result.removed.map((e) => e.path), [join(tree, "target")], "only the in-tree entry is removed");
    ok(existsSync(join(outside, "keep.bin")), "nothing outside the tree is removed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// A routed fs answers null when the distro's `du` fails, exactly as prune-wsl's sizeSync
// does. The dir is still removed; summing that null as zero would claim a measured 0 B.
test("an unmeasurable build dir keeps the freed total unknown, never zero", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t11");
    write("target/debug/obj.o", bytesOf(2048), tree);
    write("node_modules/dep/index.js", bytesOf(512), tree);
    const unknownFs = {
      existsSync,
      sizeSync: (p) => (p.endsWith("node_modules") ? null : 1024),
      rmSync,
    };
    const result = reclaimTree(tree, ["target", "node_modules"], { _fs: unknownFs });
    equal(result.removed.length, 2, "both dirs are reclaimed");
    equal(result.bytes, null, "one unmeasured dir keeps the whole total unknown, not a measured sum");
    ok(!existsSync(join(tree, "target")), "the measured dir is still removed");
    ok(!existsSync(join(tree, "node_modules")), "the unmeasured dir is still removed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an empty name list removes nothing", () => {
  const repo = ignoredRepo();
  try {
    const tree = worktree(repo, "t10");
    write("target/blob.bin", bytesOf(32), tree);
    deepEqual(reclaimTree(tree, []), { removed: [], bytes: 0 });
    ok(existsSync(join(tree, "target", "blob.bin")), "reclaim is off when no names are configured");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
