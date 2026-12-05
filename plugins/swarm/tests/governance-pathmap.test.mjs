import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import { cwdAllowed } from "../src/governance.mjs";
import { defaultManifestIo } from "../src/manifest-leaf-guard.mjs";

const MAP = [{ logical: "C:/code/repo", physical: "/home/u/code/repo", head: "abc", snapshot: "/home/u/.swarm/worktrees/s/repo" }];

test("a physical clone is judged by its logical repo", () => {
  const io = { home: "/h/.swarm", treeRoot: "/h/.swarm/worktrees", pathMap: MAP,
    repoLookup: () => ({ repo: "/home/u/code/repo" }) };
  equal(cwdAllowed("/home/u/code/repo/src", ["C:/code"], io).reason, "allowed");
});
test("a tree cut from a mapped clone is judged by the logical repo", () => {
  const io = { home: "/h/.swarm", treeRoot: "/h/.swarm/worktrees", pathMap: MAP,
    repoLookup: () => ({ repo: "/home/u/code/repo" }) };
  equal(cwdAllowed("/h/.swarm/worktrees/k/run/t", ["C:/code"], io).reason, "allowed");
});
test("an unmapped Linux path needs a Linux root", () => {
  const io = { home: "/h/.swarm", treeRoot: null, pathMap: null, repoLookup: () => ({}) };
  equal(cwdAllowed("/home/u/code/x", ["C:/code"], io).reason, "outside-roots");
  equal(cwdAllowed("/home/u/code/x", ["C:/code", "/home/u/code"], io).reason, "allowed");
});
test("a dot-dot cwd that climbs out of the mapped repo is not judged as inside it", () => {
  const io = { home: "/h/.swarm", treeRoot: "/h/.swarm/worktrees", pathMap: MAP, repoLookup: () => ({}) };
  equal(cwdAllowed("/home/u/code/repo/../../code/x", ["C:/code"], io).reason, "outside-roots");
});
test("a cwd under a Linux root listed explicitly is allowed even with a map set", () => {
  const io = { home: "/h/.swarm", treeRoot: "/h/.swarm/worktrees", pathMap: MAP, repoLookup: () => ({}) };
  equal(cwdAllowed("/home/u/code/x", ["C:/code", "/home/u/code"], io).reason, "allowed");
});

test("validation's io carries the run's path map, as dispatch's does", () => {
  const before = process.env.SWARM_PATH_MAP;
  process.env.SWARM_PATH_MAP = JSON.stringify({ entries: MAP });
  try {
    deepEqual(defaultManifestIo({}).pathMap, MAP);
  } finally {
    if (before === undefined) delete process.env.SWARM_PATH_MAP;
    else process.env.SWARM_PATH_MAP = before;
  }
});
