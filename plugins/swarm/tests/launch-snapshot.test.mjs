import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { runPlan } from "../src/scheduler.mjs";
import { checkoutToplevel, treeDirFor } from "../src/worktree.mjs";
import { CFG, initGitRepo, plan, promptOf, task, tmp } from "./helpers/scheduler-fixtures.mjs";
import { fakeSpawnFactory, makeIo } from "./helpers/fake-io.mjs";

test("a reader runs in the snapshot tree; a writer still gets its own tree", async () => {
  const repo = initGitRepo();
  const dir = tmp();
  const snap = join(dir, "snap");
  const top = checkoutToplevel(repo);
  mkdirSync(join(repo, "sub"));
  mkdirSync(join(snap, "sub"), { recursive: true });
  const prior = process.env.SWARM_PATH_MAP;
  process.env.SWARM_PATH_MAP = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: top, snapshot: snap }] });
  try {
    const p = plan(dir, [
      task("reader", { cwd: `${top}/sub`, originalCwd: `${top}/sub` }),
      task("writer", { cwd: top, originalCwd: top, worktreeName: "writer", allowedTools: "Read,Edit,Bash" }),
    ]);
    const cwds = {};
    await runPlan(p, CFG, makeIo(fakeSpawnFactory((call) => {
      cwds[["do reader", "do writer"].find((leaf) => promptOf(call)?.endsWith(leaf))] = call.opts.cwd;
      return {};
    })));
    equal(resolve(cwds["do reader"]), resolve(join(snap, "sub")), "a reader runs in the snapshot, at its declared subdirectory");
    equal(resolve(cwds["do writer"]), treeDirFor(p.resultsDir, "writer", CFG), "a writer runs in its own tree, never the snapshot");
  } finally {
    if (prior === undefined) delete process.env.SWARM_PATH_MAP;
    else process.env.SWARM_PATH_MAP = prior;
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
