import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, match, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureRepo, collectLogicalRepos, logicalOf, SnapshotTooLarge } from "../src/wsl/capture.mjs";

function root() {
  return mkdtempSync(join(tmpdir(), "swarm-capture-"));
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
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

test("a clean checkout has no snapshot", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "a\n" });
  equal(captureRepo(repo).snapshot, null);
});

test("tracked edits and untracked files are captured; ignored files are not", () => {
  const repo = makeRepo(join(root(), "repo"), { "tracked.txt": "old\n", ".gitignore": "*.log\n" });
  writeFileSync(join(repo, "tracked.txt"), "changed\n");
  writeFileSync(join(repo, "new.txt"), "hello");
  writeFileSync(join(repo, "ignored.log"), "noise");
  const s = captureRepo(repo).snapshot;
  match(Buffer.from(s.diff, "base64").toString(), /\+changed/);
  deepEqual(s.untracked.map((u) => u.path), ["new.txt"]);
  equal(Buffer.from(s.untracked[0].data, "base64").toString(), "hello");
  equal(s.untracked[0].mode, statSync(join(repo, "new.txt")).mode);
});

test("over the cap throws SnapshotTooLarge naming the largest file", () => {
  const repo = makeRepo(join(root(), "repo"));
  writeFileSync(join(repo, "big.bin"), Buffer.alloc(100));
  throws(() => captureRepo(repo, { capBytes: 10 }), (e) => e instanceof SnapshotTooLarge && /big\.bin/.test(e.message));
});

test("a detached HEAD captures branch null", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "a\n" });
  git(repo, ["checkout", "-q", "--detach"]);
  equal(captureRepo(repo).branch, null);
});

test("logical path uses forward slashes", () => {
  const repo = makeRepo(join(root(), "repo"));
  equal(captureRepo(repo).logical, canon(repo));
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

test("an untracked nested repo is skipped and the rest captured", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "a\n" });
  makeRepo(join(repo, "nested"), { "inner.txt": "inner\n" });
  writeFileSync(join(repo, "new.txt"), "hello");
  deepEqual(captureRepo(repo).snapshot.untracked.map((u) => u.path), ["new.txt"]);
});

test("an untracked symlink is captured as its target string with symlink mode bits", (t) => {
  const base = root();
  const repo = makeRepo(join(base, "repo"), { "a.txt": "a\n" });
  writeFileSync(join(base, "outside.txt"), "secret\n");
  try {
    symlinkSync("../outside.txt", join(repo, "link.txt"));
  } catch (e) {
    if (process.platform === "win32" && e.code === "EPERM") return t.skip();
    throw e;
  }
  const [u] = captureRepo(repo).snapshot.untracked;
  equal(u.path, "link.txt");
  equal(u.mode & 0o170000, 0o120000);
  equal(Buffer.from(u.data, "base64").toString(), readlinkSync(join(repo, "link.txt")));
});

test("a CRLF working copy in an autocrlf repo captures the changed line without CR bytes", () => {
  const repo = makeRepo(join(root(), "repo"), { "a.txt": "one\ntwo\nthree\n" });
  git(repo, ["config", "core.autocrlf", "true"]);
  writeFileSync(join(repo, "a.txt"), "one\r\nTWO\r\nthree\r\n");
  const diff = Buffer.from(captureRepo(repo).snapshot.diff, "base64");
  match(diff.toString(), /\+TWO/);
  equal(diff.includes(0x0d), false);
});

test("a textconv diff driver does not replace the binary patch", () => {
  const repo = makeRepo(join(root(), "repo"), { ".gitattributes": "*.bin diff=hex\n", "blob.bin": Buffer.from([0, 1, 2, 3]) });
  git(repo, ["config", "diff.hex.textconv", "cat"]);
  writeFileSync(join(repo, "blob.bin"), Buffer.from([0, 9, 9, 9, 0, 255]));
  match(Buffer.from(captureRepo(repo).snapshot.diff, "base64").toString(), /GIT binary patch/);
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
