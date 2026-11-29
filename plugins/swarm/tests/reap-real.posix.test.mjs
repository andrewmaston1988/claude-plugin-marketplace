import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reapLeaves } from "../src/reap.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";

// Real processes: a detached leaf (its own process group, as run-task spawns it) whose
// shell exits mid-child. Skipped on Windows, where reap-real.win.test.mjs covers it.
const TREE = fileURLToPath(new URL("./helpers/orphan-tree.mjs", import.meta.url));
const skip = process.platform === "win32" && "POSIX process groups";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidOf = (dir, role) => (existsSync(join(dir, `${role}.pid`)) ? Number(readFileSync(join(dir, `${role}.pid`), "utf8")) : null);

async function until(cond, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}

for (const settled of [false, true]) {
  test(`a ${settled ? "run end" : "stop"} reaps the group of a leaf whose shell exited mid-child`, { skip, timeout: 60_000 }, async () => {
    const dir = tmp();
    let rootPid;
    try {
      const startedMs = Date.now();
      const root = spawn(process.execPath, [TREE, "a", dir, ...(settled ? [] : ["stay"])], { detached: true, stdio: "ignore" });
      rootPid = root.pid;
      const exited = new Promise((r) => root.once("exit", r));
      await until(() => pidOf(dir, "e") && pidOf(dir, "b") && !alive(pidOf(dir, "b")), "the tree to come up with b gone");
      if (settled) await exited;
      const settledMs = Date.now();
      const [c, e] = [pidOf(dir, "c"), pidOf(dir, "e")];
      ok(alive(c) && alive(e), "the orphans run before the reap");
      const r = reapLeaves([{ id: "leaf", pid: rootPid, startedMs, ...(settled ? { settledMs } : {}) }], { children: new Map([["leaf", root]]) });
      equal(r.failure, null, JSON.stringify(r.failure));
      await until(() => !alive(c) && !alive(e) && !alive(rootPid), "the group to die", 5000);
    } finally {
      try { process.kill(-rootPid, "SIGKILL"); } catch { /* already gone */ }
      for (const role of ["a", "b", "c", "e"]) { const pid = pidOf(dir, role); if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
