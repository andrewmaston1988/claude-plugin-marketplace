import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { rmSync } from "node:fs";
import { captureBases } from "../src/run-bases.mjs";
import { checkoutToplevel } from "../src/worktree.mjs";
import { initGitRepo, tmp } from "./helpers/scheduler-fixtures.mjs";

test("captureBases pins the logical head, not the clone's HEAD", () => {
  const repo = initGitRepo();
  const dir = tmp();
  const physicalTop = checkoutToplevel(repo);
  const prior = process.env.SWARM_PATH_MAP;
  process.env.SWARM_PATH_MAP = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: physicalTop, head: "abc" }] });
  try {
    const tasks = [{ id: "a", originalCwd: repo, cwd: repo, worktreeName: "a" }];
    equal(captureBases(tasks, { resultsDir: dir, cwd: repo }).get(physicalTop), "abc");
  } finally {
    if (prior === undefined) delete process.env.SWARM_PATH_MAP;
    else process.env.SWARM_PATH_MAP = prior;
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
