import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatKeptWorktrees, keptWorktreesOnDisk } from "../src/results.mjs";

function finishedRun(worktreesKept) {
  const dir = mkdtempSync(join(tmpdir(), "swarm-kept-"));
  writeFileSync(join(dir, "run.log"), JSON.stringify({ ts: new Date().toISOString(), event: "run-start", tasks: [] }) + "\n");
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ finished: new Date().toISOString(), tasks: [], worktreesKept }));
  return dir;
}

const tree = { name: "write-a", branch: "swarm/r/write-a", path: "/home/u/.swarm/worktrees/r/write-a" };

test("a WSL run's kept trees are listed with their host though this machine cannot see them", () => {
  const dir = finishedRun([tree]);
  try {
    writeFileSync(join(dir, "wsl.json"), JSON.stringify({ host: "wsl:my-distro", pathMap: [], pushed: {}, failures: [] }));
    const kept = keptWorktreesOnDisk(dir);
    deepEqual(kept, [{ ...tree, host: "wsl:my-distro" }]);
    ok(formatKeptWorktrees(kept).includes(`at ${tree.path} on wsl:my-distro`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run made on this machine lists only the kept trees still on disk", () => {
  const dir = finishedRun([tree]);
  try {
    deepEqual(keptWorktreesOnDisk(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
