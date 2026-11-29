import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reapLeaves } from "../src/reap.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";

// Real processes: the orphaned tree a leaf's exited shell leaves behind. Windows only; the
// POSIX counterpart is reap-real.posix.test.mjs.
const TREE = fileURLToPath(new URL("./helpers/orphan-tree.mjs", import.meta.url));
const skip = process.platform !== "win32" && "Windows process tree";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidOf = (dir, role) => (existsSync(join(dir, `${role}.pid`)) ? Number(readFileSync(join(dir, `${role}.pid`), "utf8")) : null);

async function until(cond, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}

// Starts the tree and waits until a, c and e are up and b is gone. `stay` keeps the root alive.
async function startTree(dir, stay) {
  const startedMs = Date.now();
  const root = spawn(process.execPath, [TREE, "a", dir, ...(stay ? ["stay"] : [])], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((r) => root.once("exit", r));
  await until(() => pidOf(dir, "e") && pidOf(dir, "b") && !alive(pidOf(dir, "b")), "the tree to come up with b gone");
  return { root, exited, startedMs, rootPid: root.pid };
}

// Whatever the pin spawned dies here, pass or fail, deepest first.
function killAll(dir, rootPid) {
  const pids = ["e", "c", "b", "a"].map((r) => pidOf(dir, r)).filter(Boolean);
  for (const pid of [...pids, rootPid].filter(Boolean)) spawnSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore", windowsHide: true });
}

test("a stop reaps a live leaf and the orphans its exited shell left, and the directory frees", { skip, timeout: 60_000 }, async () => {
  const dir = tmp();
  let rootPid;
  try {
    const t = await startTree(dir, true);
    rootPid = t.rootPid;
    const [c, e] = [pidOf(dir, "c"), pidOf(dir, "e")];
    ok(alive(rootPid) && alive(c) && alive(e), "the tree must be up before the reap");
    const r = reapLeaves([{ id: "leaf", pid: rootPid, startedMs: t.startedMs }], { children: new Map([["leaf", t.root]]) });
    equal(r.failure, null, JSON.stringify(r.failure));
    await sleep(500);
    ok(!alive(rootPid), "the leaf process is gone");
    ok(!alive(c), "the orphaned child is gone");
    ok(!alive(e), "the orphaned grandchild is gone");
    rmSync(join(dir, "work"), { recursive: true, force: true }); // EBUSY while an orphan holds its cwd
  } finally { killAll(dir, rootPid); rmSync(dir, { recursive: true, force: true }); }
});

test("a run end reaps the orphans a settled leaf left behind", { skip, timeout: 60_000 }, async () => {
  const dir = tmp();
  let rootPid;
  try {
    const t = await startTree(dir, false);
    rootPid = t.rootPid;
    await t.exited;
    const settledMs = Date.now();
    const [c, e] = [pidOf(dir, "c"), pidOf(dir, "e")];
    ok(!alive(rootPid) && alive(c) && alive(e), "the leaf has exited but its orphans run on");
    const r = reapLeaves([{ id: "leaf", pid: rootPid, startedMs: t.startedMs, settledMs }]);
    equal(r.failure, null, JSON.stringify(r.failure));
    await sleep(500);
    ok(!alive(c), "the orphaned child is gone");
    ok(!alive(e), "the orphaned grandchild is gone");
    rmSync(join(dir, "work"), { recursive: true, force: true });
  } finally { killAll(dir, rootPid); rmSync(dir, { recursive: true, force: true }); }
});
