// The ownership rule behind the both-root prune: one physical tree can belong to only
// one same-name run, ownership is resolved before dedupe across every lane, and the
// both-root cleanup and config handoff. The destructive half is prune-execute.test.mjs.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsDefault from "node:fs";
import * as nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  discoveredLanes, heldTrees, ownerOf, sharedRunTail,
} from "../src/prune-discover.mjs";
import { execute, plan, reposOfTrees, runForPrune } from "../src/prune.mjs";
import { runScopeKey } from "../src/worktree.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "prune-owner-"));
  const home = join(dir, "fixture-home");
  return {
    dir,
    home,
    mkdir: (p) => (mkdirSync(p, { recursive: true }), p),
    write: (p, body = "x\n") => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, body)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const silentGit = () => ({ status: 0, stdout: "", stderr: "" });

// A git stand-in that answers the three discovery questions: a registration list, the
// run-scope refs, and no linked worktree answers.
function discoveryGit({ registrations = "", refs = () => "" } = {}) {
  return (args) => {
    if (args[0] === "worktree" && args[1] === "list") return { status: 0, stdout: registrations, stderr: "" };
    if (args[0] === "for-each-ref" && !args.includes("--contains")) {
      return { status: 0, stdout: refs(args[2] || ""), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
}

test("ownerOf: a tree inside the run dir, or named by the run's own record, is owned", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const inside = f.mkdir(join(runDir, "wt-impl"));
    equal(ownerOf(runDir, inside, { home: f.home }), resolve(runDir), "a pre-upgrade wt-* tree rides the run dir");

    const tree = f.mkdir(join(f.dir, "trees", "R", "X", "impl"));
    f.write(join(runDir, "trees", "impl.json"), JSON.stringify({ name: "impl", path: tree }));
    equal(ownerOf(runDir, tree, { home: f.home }), resolve(runDir),
      "the run's own trees/<name>.json proves ownership");
  } finally {
    f.cleanup();
  }
});

test("sharedRunTail: only a non-empty same-tail side is a competitor; an empty dir is the empty side", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const other = join(f.home, "runs", "R", "X");
    const tree = f.mkdir(join(f.dir, "trees", "R", "X", "impl"));

    deepEqual(sharedRunTail(runDir, { home: f.home }), { shared: false, others: [] }, "no other root holds the tail");
    f.mkdir(other);
    deepEqual(sharedRunTail(runDir, { home: f.home }), { shared: false, others: [] }, "an empty side is not a run");
    f.write(join(other, "run.log"), "{}\n");
    deepEqual(sharedRunTail(runDir, { home: f.home }), { shared: true, others: [resolve(other)] });
    equal(ownerOf(runDir, tree, { home: f.home }), null, "a recordless tree in a shared tail has no owner");
  } finally {
    f.cleanup();
  }
});

test("ownerOf: a dead skeleton competitor does not split ownership; a live one does, judged with the configured lease", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const skeleton = f.mkdir(join(f.home, "runs", "R", "X"));
    f.write(join(skeleton, "engine.lock"), "2026-01-01T00:00:00.000Z 1 host\n");
    const tree = f.mkdir(join(f.dir, "trees", "R", "X", "impl"));

    let seen = null;
    const deadSkeleton = (dir, opts) => { seen = { dir, opts }; return dir === resolve(skeleton); };
    equal(ownerOf(runDir, tree, { home: f.home, heartbeatMs: 60_000, isSkeleton: deadSkeleton }), resolve(runDir),
      "a dead skeleton is an empty side, so the surviving run owns the tree");
    equal(seen?.opts?.heartbeatMs, 60_000, "the configured lease reaches the classifier");
    equal(ownerOf(runDir, tree, { home: f.home, heartbeatMs: 60_000, isSkeleton: () => false }), null,
      "a live claim is never a skeleton");
  } finally {
    f.cleanup();
  }
});

test("ownerOf: two runs' records naming one path are ambiguous the same way", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const other = f.mkdir(join(f.home, "runs", "R", "X"));
    f.write(join(other, "run.log"), "{}\n");
    const tree = f.mkdir(join(f.dir, "trees", "R", "X", "impl"));
    f.write(join(runDir, "trees", "impl.json"), JSON.stringify({ name: "impl", path: tree }));
    f.write(join(other, "trees", "impl.json"), JSON.stringify({ name: "impl", path: tree }));
    equal(ownerOf(runDir, tree, { home: f.home }), null);
  } finally {
    f.cleanup();
  }
});

test("heldTrees scans the scratch dir of every tree root and can restrict itself to the given roots", () => {
  const f = fixture();
  const prior = process.env.SWARM_HOME;
  process.env.SWARM_HOME = f.home;
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const newRoot = join(f.dir, "new-trees");
    const legacyRoot = join(f.home, "worktrees");
    const fresh = f.mkdir(join(newRoot, "R", "X", "fresh"));
    const legacy = f.mkdir(join(legacyRoot, "R", "X", "legacy"));
    const cfg = { treeRoot: newRoot };

    const all = heldTrees(runDir, { cfg, home: f.home });
    equal(all.length, 2, JSON.stringify(all));
    ok(all.some((t) => t.path === resolve(fresh) && t.owner === resolve(runDir)), JSON.stringify(all));
    ok(all.some((t) => t.path === resolve(legacy) && t.owner === resolve(runDir)), JSON.stringify(all));

    const oldOnly = heldTrees(runDir, { cfg, home: f.home, within: [legacyRoot] });
    deepEqual(oldOnly.map((t) => t.path), [resolve(legacy)], "the mover's inventory keeps only the old root");
  } finally {
    process.env.SWARM_HOME = prior;
    f.cleanup();
  }
});

test("discoveredLanes: ownership is resolved before dedupe, so a summary-first tree keeps its owner", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const newRoot = join(f.dir, "new-trees");
    const tree = f.mkdir(join(newRoot, "R", "X", "impl"));
    const cfg = { treeRoot: newRoot };
    const run = {
      repos: [f.dir], resultsDir: runDir,
      worktreesKept: [{ name: "impl", path: tree, branch: "swarm/x", repo: f.dir }],
    };
    const lanes = [...discoveredLanes(run, discoveryGit(), nodeFs, { cfg, home: f.home })];
    equal(lanes.length, 1, JSON.stringify(lanes));
    equal(lanes[0].path, resolve(tree));
    equal(lanes[0].owner, resolve(runDir), "the summary lane cannot reach plan without its owner");
  } finally {
    f.cleanup();
  }
});

test("discoveredLanes: a registration-only tree carries the same resolved owner", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const newRoot = join(f.dir, "new-trees");
    // Nested one level below the scratch dir: heldTrees does not see this tree itself, so
    // only the registration lane can produce the row.
    const tree = f.mkdir(join(newRoot, "R", "X", "nested", "reg"));
    const cfg = { treeRoot: newRoot };
    const registrations = ["worktree " + tree, "HEAD " + "a".repeat(40), "branch refs/heads/swarm/x"].join("\n");
    const run = { repos: [f.dir], resultsDir: runDir, worktreesKept: [] };
    const lanes = [...discoveredLanes(run, discoveryGit({ registrations }), nodeFs, { cfg, home: f.home })];
    const lane = lanes.find((l) => l.path === resolve(tree));
    ok(lane, JSON.stringify(lanes));
    equal(lane.owner, resolve(runDir), "a registration is not itself proof of ownership, but this tail is unique");
  } finally {
    f.cleanup();
  }
});

test("discoveredLanes: a non-empty same-name sibling makes every tree lane ownerless", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const sibling = f.mkdir(join(f.home, "runs", "R", "X"));
    f.write(join(sibling, "run.log"), "{}\n");
    const newRoot = join(f.dir, "new-trees");
    const tree = f.mkdir(join(newRoot, "R", "X", "impl"));
    const cfg = { treeRoot: newRoot };
    const run = { repos: [f.dir], resultsDir: runDir, worktreesKept: [{ name: "impl", path: tree, branch: "swarm/x", repo: f.dir }] };
    const lanes = [...discoveredLanes(run, discoveryGit(), nodeFs, { cfg, home: f.home })];
    equal(lanes.length, 1, JSON.stringify(lanes));
    equal(lanes[0].owner, null, "the sibling may hold the same physical tree");
    deepEqual(lanes[0].sharedWith, [resolve(sibling)], "the refusal names the other run dir");

    const args = { extraBases: [], measureBytes: true, stopAtBlocker: false, deadline: Infinity, taken: null };
    const { rows } = plan(run, discoveryGit(), nodeFs, { ...args, cfg, home: f.home });
    equal(rows[0].owner, null);
    deepEqual(rows[0].sharedWith, [resolve(sibling)], "the owner and its reason survive the row builders");
  } finally {
    f.cleanup();
  }
});

test("discoveredLanes: the unlinked lane carries the same owner tag", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const tree = f.mkdir(join(f.dir, "gone-link", "R", "X", "impl"));
    const cfg = { treeRoot: join(f.dir, "gone-link") };
    const git = (args) => {
      if (args[0] === "worktree" && args[1] === "list") return { status: 0, stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return { status: 0, stdout: "/elsewhere", stderr: "" };
      return { status: 1, stdout: "", stderr: "" };
    };
    const run = { repos: [f.dir], resultsDir: runDir, worktreesKept: [{ name: "impl", path: tree, branch: "swarm/x", repo: f.dir }] };
    const lanes = [...discoveredLanes(run, git, nodeFs, { cfg, home: f.home })];
    const lane = lanes.find((l) => l.path === resolve(tree));
    equal(lane?.unlinked, true, JSON.stringify(lanes));
    equal(lane.owner, resolve(runDir), "the unlinked lane cannot lose the verdict");
  } finally {
    f.cleanup();
  }
});

test("discoveredLanes: a branch under the run's own scope is owned; a legacy-scope branch defers to a live or non-empty sibling", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const other = join(f.home, "runs", "R", "X");
    const own = `swarm/${runScopeKey(runDir)}/own`;
    const legacy = `swarm/${runScopeKey(other)}/legacy`;
    const refs = (scope) => (
      scope.includes(runScopeKey(runDir)) ? own : scope.includes(runScopeKey(other)) ? legacy : ""
    );
    const cfg = {};
    const args = { extraBases: [], measureBytes: true, stopAtBlocker: false, deadline: Infinity, taken: null };

    const open = [...discoveredLanes({ repos: [f.dir], resultsDir: runDir, worktreesKept: [] },
      discoveryGit({ refs }), nodeFs, { cfg, home: f.home })];
    const openOwn = open.find((l) => l.branch === own);
    const openLegacy = open.find((l) => l.branch === legacy);
    equal(openOwn?.owner, resolve(runDir), "the run's own scope is owned unconditionally");
    equal(openLegacy?.owner, resolve(runDir), "an absent sibling leaves the other spelling to this run");

    // An empty sibling is still the empty side.
    f.mkdir(other);
    const empty = plan({ repos: [f.dir], resultsDir: runDir, worktreesKept: [] },
      discoveryGit({ refs }), nodeFs, { ...args, cfg, home: f.home });
    equal(empty.rows.find((r) => r.branch === legacy)?.owner, resolve(runDir));

    // A non-empty sibling owns that spelling.
    f.write(join(other, "run.log"), "{}\n");
    const taken = plan({ repos: [f.dir], resultsDir: runDir, worktreesKept: [] },
      discoveryGit({ refs }), nodeFs, { ...args, cfg, home: f.home });
    equal(taken.rows.find((r) => r.branch === own)?.owner, resolve(runDir), "addBranchRow copies the owner");
    equal(taken.rows.find((r) => r.branch === legacy)?.owner, null, "the sibling owns the legacy scope");

    // The configured classifier makes a dead skeleton sibling an empty side.
    const withSkeleton = plan({ repos: [f.dir], resultsDir: runDir, worktreesKept: [] },
      discoveryGit({ refs }), nodeFs,
      { ...args, cfg, home: f.home, heartbeatMs: 60_000, isSkeleton: (dir) => dir === resolve(other) });
    equal(withSkeleton.rows.find((r) => r.branch === legacy)?.owner, resolve(runDir),
      "the classifier and lease reach the branch lane through plan");
  } finally {
    f.cleanup();
  }
});


test("reposOfTrees scans the run dir and the formula scratch dir of every tree root", () => {
  const prior = process.env.SWARM_HOME;
  const f = fixture();
  process.env.SWARM_HOME = f.home;
  try {
    const runDir = join(f.home, "output", "R", "X");
    const newRoot = join(f.dir, "new-trees");
    f.mkdir(newRoot);
    f.mkdir(join(f.home, "worktrees"));
    const scratch = [runDir, join(newRoot, "R", "X"), join(f.home, "worktrees", "R", "X")].map((p) => resolve(p));
    const reads = [];
    const fs = {
      readdirSync: (p) => { reads.push(resolve(p)); return []; },
      existsSync: () => false,
    };
    const spawn = () => ({ status: 1, stdout: "", stderr: "" });
    deepEqual(reposOfTrees(fs, runDir, spawn, { cfg: { treeRoot: newRoot } }), []);
    for (const p of scratch) ok(reads.includes(p), `${p} must be scanned: ${reads.join(", ")}`);
  } finally {
    process.env.SWARM_HOME = prior;
    f.cleanup();
  }
});

test("runForPrune hands its config to the both-root repo scan", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const customRoot = join(f.dir, "custom-trees");
    const tree = f.mkdir(join(customRoot, "R", "X", "impl"));
    f.write(join(tree, ".git"), "gitdir: /repo/.git/worktrees/impl\n");
    const spawnSync = (cmd, args) => (args[0] === "rev-parse" && args[1] === "--git-common-dir"
      ? { status: 0, stdout: "/repo/.git", stderr: "" }
      : { status: 1, stdout: "", stderr: "" });

    const without = runForPrune(runDir, { fs: nodeFs, spawnSync });
    ok(without.error, "without the config a recordless custom-root tree is invisible");
    const withCfg = runForPrune(runDir, { fs: nodeFs, spawnSync, cfg: { treeRoot: customRoot } });
    // The repo is the one git printed, in its own spelling: re-rooting `/repo` onto the current
    // drive would name a repo that is not the one the tree was cut from.
    deepEqual(withCfg.run?.repos, ["/repo"], JSON.stringify(withCfg));
  } finally {
    f.cleanup();
  }
});


// The destructive step re-asks ownership for every row. Re-reading the whole record store
// per row is R*T reads inside the mutex-refreshed prune window; one memo per execute does it.
test("execute re-reads the tree store once per run, not once per row", () => {
  const f = fixture();
  const N = 10;
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const root = join(f.dir, "trees");
    const rows = [];
    for (let i = 0; i < N; i++) {
      const tree = f.mkdir(join(root, "R", "X", `t${i}`));
      f.write(join(runDir, "trees", `t${i}.json`), JSON.stringify({ name: `t${i}`, path: tree }));
      rows.push({ path: tree, branch: `swarm/t${i}`, repo: "/repo", owner: runDir });
    }
    const reads = [];
    const real = fsDefault.readFileSync;
    fsDefault.readFileSync = (p, ...args) => {
      if (String(p).startsWith(join(runDir, "trees"))) reads.push(String(p));
      return real(p, ...args);
    };
    syncBuiltinESMExports();
    try { execute(rows, silentGit(), nodeFs, { resultsDir: runDir, home: f.home }); }
    finally { fsDefault.readFileSync = real; syncBuiltinESMExports(); }
    ok(reads.length <= N * 3 + 4, `one pass over the store per phase, not ${N}x per row: ${reads.length} reads for ${N} rows`);
  } finally {
    f.cleanup();
  }
});

// Ownership asks about every tree in a run, so re-reading the whole record store per tree
// is T^2 reads in one discovery pass.
test("heldTrees reads a run's tree store once, not once per tree per record", () => {
  const f = fixture();
  const N = 12;
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const root = join(f.dir, "trees");
    for (let i = 0; i < N; i++) {
      const tree = f.mkdir(join(root, "R", "X", `t${i}`));
      f.write(join(runDir, "trees", `t${i}.json`), JSON.stringify({ name: `t${i}`, path: tree }));
    }
    const reads = [];
    const real = fsDefault.readFileSync;
    fsDefault.readFileSync = (p, ...args) => {
      if (String(p).startsWith(join(runDir, "trees"))) reads.push(String(p));
      return real(p, ...args);
    };
    syncBuiltinESMExports();
    let rows;
    try { rows = heldTrees(runDir, { cfg: { treeRoot: root }, home: f.home }); }
    finally { fsDefault.readFileSync = real; syncBuiltinESMExports(); }
    equal(rows.length, N);
    ok(reads.length <= N + 2, `one pass over the store, not ${N}x: ${reads.length} reads for ${N} trees`);
  } finally {
    f.cleanup();
  }
});
