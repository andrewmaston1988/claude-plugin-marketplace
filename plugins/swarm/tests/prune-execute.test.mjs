// prune's destructive half: every step gated on a positive ownership verdict, the fresh
// re-ask at the commit point, the shared deferred record cleanup, and empty-parent removal.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execute } from "../src/prune.mjs";
import { ownerOf } from "../src/prune-discover.mjs";
import { bindEngineClaim, unbindEngineClaim, EngineClaimLost, mutationLockPath } from "../src/engine-claim-guard.mjs";
import { hostId } from "../src/wsl/paths.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "prune-execute-"));
  return {
    dir,
    home: join(dir, "fixture-home"),
    mkdir: (p) => (mkdirSync(p, { recursive: true }), p),
    write: (p, body = "x\n") => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, body)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const silentGit = () => ({ status: 0, stdout: "", stderr: "" });

test("execute refuses a missing or null owner for every destructive step, and the owner removes", () => {
  const resultsDir = "/run";
  const fs = { existsSync: () => true, rmSync: () => {} };

  for (const owner of [undefined, null]) {
    const calls = [];
    const git = (args) => { calls.push(args.join(" ")); return { status: 0, stdout: "", stderr: "" }; };
    const row = { path: "/run/wt", branch: "swarm/a", repo: "/repo" };
    if (owner !== undefined) row.owner = owner;
    const { failed } = execute([row], git, fs, { resultsDir });
    equal(failed.length, 1, `owner ${String(owner)} must be refused`);
    equal(calls.length, 0, "nothing destructive runs for an unowned tree");

    const calls2 = [];
    const git2 = (args) => { calls2.push(args.join(" ")); return { status: 0, stdout: "", stderr: "" }; };
    const branch = execute([{ path: null, branch: "swarm/b", repo: "/repo", owner }], git2, fs, { resultsDir });
    equal(branch.failed.length, 1, "a branch-only row takes the same gate");
    equal(calls2.length, 0);
  }

  const calls = [];
  const git = (args) => { calls.push(args.join(" ")); return { status: 0, stdout: "", stderr: "" }; };
  const owned = execute([{ path: "/run/wt", branch: "swarm/a", repo: "/repo", owner: resultsDir }], git, fs, { resultsDir });
  deepEqual(owned.failed, []);
  ok(calls.includes("worktree remove --force /run/wt"), calls.join("\n"));
  ok(calls.includes("branch -D swarm/a"), calls.join("\n"));

  const branchCalls = [];
  const branchGit = (args) => { branchCalls.push(args.join(" ")); return { status: 0, stdout: "", stderr: "" }; };
  const branchOwned = execute([{ path: null, branch: "swarm/b", repo: "/repo", owner: resultsDir }], branchGit, fs, { resultsDir });
  deepEqual(branchOwned.failed, []);
  deepEqual(branchCalls, ["branch -D swarm/b"]);

  // A verdict naming a different run dir is just as unowned as a missing one.
  const otherCalls = [];
  const otherGit = (args) => { otherCalls.push(args.join(" ")); return { status: 0, stdout: "", stderr: "" }; };
  const other = execute([{ path: "/run/wt", branch: "swarm/a", repo: "/repo", owner: "/runs/R/X" }], otherGit, fs, { resultsDir });
  equal(other.failed.length, 1);
  equal(otherCalls.length, 0);

  // A null resultsDir must never pass `undefined === undefined`.
  const noDir = execute([{ path: "/run/wt", branch: "swarm/a", repo: "/repo" }], git, fs, {});
  equal(noDir.failed.length, 1);
});

test("execute names both run dirs and the reconcile steps for an ambiguous row", () => {
  const git = silentGit();
  const fs = { existsSync: () => true, rmSync: () => {} };
  const row = { path: "/home/output/R/X/tree", branch: "swarm/a", repo: "/repo", owner: null, sharedWith: ["/home/runs/R/X"] };
  const { failed } = execute([row], git, fs, { resultsDir: "/home/output/R/X" });
  equal(failed.length, 1);
  ok(failed[0].reason.includes("/home/runs/R/X"), failed[0].reason);
  ok(/inspect|reconcile/.test(failed[0].reason), failed[0].reason);
});

test("execute re-asks ownership at the destructive step: a sibling's mid-pass record refuses it", () => {
  const f = fixture();
  try {
    const runDir = resolve(f.mkdir(join(f.home, "output", "R", "X")));
    const other = join(f.home, "runs", "R", "X");
    const tree1 = f.mkdir(join(f.dir, "trees", "R", "X", "impl-1"));
    const tree2 = f.mkdir(join(f.dir, "trees", "R", "X", "impl-2"));
    f.write(join(runDir, "trees", "impl-1.json"), JSON.stringify({ name: "impl-1", path: tree1 }));
    f.write(join(runDir, "trees", "impl-2.json"), JSON.stringify({ name: "impl-2", path: tree2 }));
    f.write(join(other, "run.log"), "{}\n");
    equal(ownerOf(runDir, tree1, { home: f.home }), runDir);
    equal(ownerOf(runDir, tree2, { home: f.home }), runDir);
    const calls = [];
    const git = (args) => {
      calls.push(args.join(" "));
      // Mid-pass: while row 1 is being removed, the sibling records tree2.
      if (calls.length === 1) {
        f.write(join(other, "trees", "impl-2.json"), JSON.stringify({ name: "impl-2", path: tree2 }));
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const { failed } = execute(
      [
        { path: tree1, branch: "swarm/impl-1", repo: "/repo", owner: runDir },
        { path: tree2, branch: "swarm/impl-2", repo: "/repo", owner: runDir },
      ],
      git, { ...nodeFs, existsSync: () => true, rmSync: () => {} },
      { resultsDir: runDir, home: f.home },
    );
    equal(failed.length, 1, "tree2 recorded by sibling mid-pass must be refused");
    equal(failed[0].row.path, tree2);
    ok(calls.every((c) => !c.includes("impl-2")), "nothing destructive runs against tree2");
  } finally {
    f.cleanup();
  }
});

test("execute keeps the batch going when a record drop's fence is busy, and surfaces the record", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const trees = [0, 1].map((i) => {
      const p = f.mkdir(join(f.dir, "lost-trees", `impl-${i}`));
      f.write(join(runDir, "trees", `impl-${i}.json`), JSON.stringify({ name: `impl-${i}`, path: p }));
      return p;
    });
    // A live same-host writer holds the fence the record unlink needs. The trees are
    // already removed by the time the drop runs, which is what makes it a deferral.
    writeFileSync(mutationLockPath(runDir), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    const calls = [];
    const git = (args) => { calls.push(args.join(" ")); return { status: 0, stdout: "", stderr: "" }; };
    const gone = new Set(trees);
    const fs = { ...nodeFs, existsSync: (p) => (gone.has(p) ? false : nodeFs.existsSync(p) || p === "/repo"), rmSync: () => {} };
    const rows = trees.map((p, i) => ({ path: p, branch: `swarm/impl-${i}`, repo: "/repo", owner: runDir }));
    const { failed } = execute(rows, git, fs, { resultsDir: runDir, home: f.home, _mutationWaitMs: 20 });
    equal(failed.length, 2, "each removed row surfaces the record it could not drop");
    for (const [i, row] of rows.entries()) {
      ok(calls.includes(`worktree remove --force ${row.path}`), `row ${i} is removed even after an earlier fence refused`);
      ok(failed.find((entry) => entry.row === row).reason.includes(`impl-${i}`), "the reason names the surviving record");
      ok(nodeFs.existsSync(join(runDir, "trees", `impl-${i}.json`)), "the record survives for the run-end retry");
    }
  } finally {
    f.cleanup();
  }
});

test("execute reads the run's record store once per pass, not once per row", () => {
  const f = fixture();
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const count = 40;
    const records = Array.from({ length: count }, (_, i) => ({
      name: `t${i}`, path: f.mkdir(join(f.dir, "external", `t${i}`)), branch: `swarm/t${i}`, repo: "/repo",
    }));
    for (const rec of records) f.write(join(runDir, "trees", `${rec.name}.json`), JSON.stringify(rec));
    const treesDir = join(runDir, "trees");
    let listings = 0;
    let reads = 0;
    const fs = {
      ...nodeFs,
      readdirSync: (p) => { if (resolve(p) === resolve(treesDir)) listings++; return nodeFs.readdirSync(p); },
      readFileSync: (p) => { reads++; return nodeFs.readFileSync(p); },
      existsSync: (p) => p === "/repo" || nodeFs.existsSync(p),
    };
    const rows = records.map((rec) => ({ ...rec, owner: runDir }));
    const { failed } = execute(rows, silentGit, fs, { resultsDir: runDir, home: f.home });
    equal(failed.length, 0);
    equal(listings, 1, `the store is read once, not once per row (${listings} listings for ${count} rows)`);
    ok(reads <= count + 1, `${reads} record reads for ${count} records`);
  } finally {
    f.cleanup();
  }
});

test("execute: emptied scratch parents are removed under every tree root", () => {
  const f = fixture();
  const prior = process.env.SWARM_HOME;
  process.env.SWARM_HOME = f.home;
  try {
    const runDir = f.mkdir(join(f.home, "output", "R", "X"));
    const newRoot = join(f.dir, "new-trees");
    const oldRun = f.mkdir(join(f.home, "worktrees", "R", "X"));
    const newRun = f.mkdir(join(newRoot, "R", "X"));
    execute([], silentGit(), nodeFs, { resultsDir: runDir, cfg: { treeRoot: newRoot } });
    ok(!nodeFs.existsSync(oldRun), "the old root's emptied <run> parent is removed after the move");
    ok(!nodeFs.existsSync(newRun), "and so is the configured root's");
  } finally {
    process.env.SWARM_HOME = prior;
    f.cleanup();
  }
});

test("execute drops a dead tree record only under the bound claim", () => {
  const f = fixture();
  try {
    const resultsDir = f.mkdir(join(f.home, "output", "R", "X"));
    const gone = join(f.dir, "trees", "impl");
    const record = join(resultsDir, "trees", "impl.json");
    f.write(record, JSON.stringify({ name: "impl", path: gone }));
    const row = { path: gone, unlinked: true, owner: resultsDir, repo: join(f.dir, "no-repo") };
    bindEngineClaim(resultsDir, { path: join(resultsDir, "engine.lock"), ino: 1, line: "lost" }, () => false);
    try {
      let threw = null;
      try { execute([row], silentGit(), nodeFs, { resultsDir }); } catch (e) { threw = e; }
      ok(threw instanceof EngineClaimLost, "the record drop is fenced by the bound claim");
      ok(nodeFs.existsSync(record), "a displaced engine drops no record");
    } finally { unbindEngineClaim(resultsDir); }
    execute([row], silentGit(), nodeFs, { resultsDir });
    ok(!nodeFs.existsSync(record), "the record is dropped when the engine holds the claim");
  } finally {
    f.cleanup();
  }
});
