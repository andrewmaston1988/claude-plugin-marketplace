import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneOrigin } from "../src/wsl/remote.mjs";
import { buildSnapshot, ensureClone, ForeignClone, removeSnapshot, runGit, syncClone } from "../src/wsl/repos.mjs";
import { git, fixture, pushFixture } from "./helpers/wsl-exec-fixture.mjs";

test("registration initializes a repo without a requester remote and is idempotent", () => {
  const cloneRoot = mkdtempSync(join(tmpdir(), "wsl-clone-"));
  const remote = { name: "app with spaces", logical: "D:/not/mounted/app with spaces" };
  const physical = ensureClone(remote, { cloneRoot, create: true });
  equal(physical, join(cloneRoot, remote.name));
  equal(ensureClone(remote, { cloneRoot, create: true }), physical);
  equal(git(physical, ["remote"]), "");
  equal(git(physical, ["config", "--get", "swarm.logicalRepo"]), remote.logical);
  throws(() => ensureClone({ ...remote, logical: "E:/elsewhere/app with spaces" }, { cloneRoot, create: true }), ForeignClone);
  throws(() => ensureClone({ ...remote, name: "../outside" }, { cloneRoot, create: true }), ForeignClone);
});

test("linked worktree and main checkout address the same service clone", () => {
  const f = fixture();
  const linked = join(f.base, "linked");
  git(f.logical, ["worktree", "add", "--detach", linked]);
  deepEqual(cloneOrigin(linked), cloneOrigin(f.logical));
});

test("a pushed snapshot exposes its requester commit without a clone-side fetch", () => {
  const f = fixture();
  git(f.logical, ["commit", "-qm", "local only", "--allow-empty"]);
  f.repos[0].head = git(f.logical, ["rev-parse", "HEAD"]);
  pushFixture(f);
  const { head, snapshot } = f.repos[0];
  const calls = [];
  const gitSpy = (args, options) => {
    calls.push(args);
    return runGit(args, options);
  };
  equal(syncClone(f.clonePath, head, snapshot, { git: gitSpy }), git(f.logical, ["rev-parse", snapshot]));
  ok(calls.every(([cmd]) => cmd !== "fetch"));
  throws(() => syncClone(f.clonePath, "0".repeat(40), snapshot), /does not have .* as its parent/);
  throws(() => syncClone(f.clonePath, head, "refs/heads/main"), /invalid snapshot ref/);
});

test("a snapshot checkout skips LFS smudge and refuses to replace an existing directory", () => {
  const f = fixture();
  pushFixture(f);
  const dir = join(f.base, "snapshot");
  const { head, snapshot } = f.repos[0];
  mkdirSync(dir);
  writeFileSync(join(dir, "keep.txt"), "keep");
  throws(() => buildSnapshot(f.clonePath, head, snapshot, dir), /already exists/);
  ok(existsSync(join(dir, "keep.txt")));
  let skip;
  buildSnapshot(f.clonePath, head, snapshot, join(f.base, "other"), {
    git: (args, options) => {
      if (args[0] === "worktree") skip = options.env.GIT_LFS_SKIP_SMUDGE;
      return runGit(args, options);
    },
  });
  equal(skip, "1");
});

test("snapshot cleanup protects the clone and unrelated directories", () => {
  const f = fixture();
  pushFixture(f);
  const { head, snapshot } = f.repos[0];
  const tree = buildSnapshot(f.clonePath, head, snapshot, join(f.base, "tree"));
  throws(() => removeSnapshot(f.clonePath, f.clonePath), /main worktree/);
  throws(() => removeSnapshot(f.clonePath, f.logical), /is not a worktree/);
  removeSnapshot(f.clonePath, tree);
  ok(!existsSync(tree));
  ok(existsSync(f.logical));
  ok(existsSync(f.clonePath));
});
