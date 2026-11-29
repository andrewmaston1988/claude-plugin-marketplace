import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reapLeaves } from "../src/reap.mjs";
import { listProcesses, liveDescendants } from "../src/process-listing.mjs";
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
// A gated tree holds a and b until the heartbeat's listing has been taken, as the engine does
// while a leaf runs; `tree` is what that listing recorded. An ungated one models a stranger.
async function startTree(dir, { stay = false, gated = true } = {}) {
  if (gated) writeFileSync(join(dir, "gated"), "");
  const startedMs = Date.now();
  const root = spawn(process.execPath, [TREE, "a", dir, ...(stay ? ["stay"] : [])], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((r) => root.once("exit", r));
  let tree = [];
  if (gated) {
    await until(() => pidOf(dir, "e"), "the tree to come up");
    const listing = listProcesses(spawnSync);
    ok(!listing.error, listing.error);
    tree = liveDescendants(listing.procs, root.pid);
    ok(tree.length >= 3, `the sample must hold b, c and e, got ${JSON.stringify(tree)}`);
    writeFileSync(join(dir, "release"), "");
  }
  await until(() => pidOf(dir, "e") && pidOf(dir, "b") && !alive(pidOf(dir, "b")), "the tree to come up with b gone");
  return { root, exited, startedMs, rootPid: root.pid, tree };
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
    const t = await startTree(dir, { stay: true });
    rootPid = t.rootPid;
    const [c, e] = [pidOf(dir, "c"), pidOf(dir, "e")];
    ok(alive(rootPid) && alive(c) && alive(e), "the tree must be up before the reap");
    const r = reapLeaves([{ id: "leaf", pid: rootPid, startedMs: t.startedMs, tree: t.tree }], { children: new Map([["leaf", t.root]]) });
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
    const t = await startTree(dir);
    rootPid = t.rootPid;
    await t.exited;
    const settledMs = Date.now();
    const [c, e] = [pidOf(dir, "c"), pidOf(dir, "e")];
    ok(!alive(rootPid) && alive(c) && alive(e), "the leaf has exited but its orphans run on");
    const r = reapLeaves([{ id: "leaf", pid: rootPid, startedMs: t.startedMs, settledMs, tree: t.tree }]);
    equal(r.failure, null, JSON.stringify(r.failure));
    await sleep(500);
    ok(!alive(c), "the orphaned child is gone");
    ok(!alive(e), "the orphaned grandchild is gone");
    rmSync(join(dir, "work"), { recursive: true, force: true });
  } finally { killAll(dir, rootPid); rmSync(dir, { recursive: true, force: true }); }
});

test("a run end spares an unrelated orphan tree born inside the leaf's window", { skip, timeout: 60_000 }, async () => {
  const dir = tmp();
  const other = tmp();
  let rootPid;
  let otherRoot;
  try {
    const t = await startTree(dir);
    rootPid = t.rootPid;
    const stranger = await startTree(other, { gated: false }); // born after the leaf started, its shell gone
    otherRoot = stranger.rootPid;
    await t.exited;
    const settledMs = Date.now();
    const [c, e, c2, e2] = [pidOf(dir, "c"), pidOf(dir, "e"), pidOf(other, "c"), pidOf(other, "e")];
    ok(alive(c) && alive(e) && alive(c2) && alive(e2), "both orphaned trees are up");
    const r = reapLeaves([{ id: "leaf", pid: rootPid, startedMs: t.startedMs, settledMs, tree: t.tree }]);
    equal(r.failure, null, JSON.stringify(r.failure));
    await sleep(500);
    ok(!alive(c) && !alive(e), "the leaf's recorded orphans are gone");
    ok(alive(c2) && alive(e2), "the stranger's orphans were never recorded, so they live");
    rmSync(join(dir, "work"), { recursive: true, force: true });
  } finally { killAll(dir, rootPid); killAll(other, otherRoot); rmSync(dir, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

// The Git Bash shape the heartbeat's lineage sample cannot see: `bash -c 'node … & sleep N'`
// puts msys intermediates between the recorded shell chain and the node, and they live tens of
// milliseconds. Here the leaf's own shell exits at once, leaving an inner bash and the node
// whose parent chain no longer reaches the recorded root. With NO leaf-tree sample, only the
// environment marker (SWARM_LEAF=1 plus the leaf's CORRELATION_ID, inherited by every
// descendant) can prove the node is the leaf's.
const bash = process.platform === "win32" ? spawnSync("where", ["bash"], { encoding: "utf8", windowsHide: true }).stdout?.split(/\r?\n/)[0]?.trim() : "";
const bashSkip = skip || (!bash && "no Git Bash on PATH");

test("a run end kills the node a Git Bash leaf backgrounded, with no lineage sample, and spares the unmarked and the other leaf's", { skip: bashSkip, timeout: 90_000 }, async () => {
  const [dir, noMarker, otherLeaf] = [tmp(), tmp(), tmp()];
  const corr = `swarm:pin-${process.pid}-${Date.now()}:leaf`;
  const { SWARM_LEAF: _l, CORRELATION_ID: _c, ...scrubbed } = process.env;
  const spawned = [];
  const start = (cmd, args, env) => { const c = spawn(cmd, args, { env, stdio: "ignore", windowsHide: true }); spawned.push(c); return c; };
  try {
    const startedMs = Date.now();
    const fwd = (p) => p.replaceAll("\\", "/"); // the paths hold no spaces, so they travel unquoted through two shells
    const leaf = start(bash, ["-c", `bash -c 'node ${fwd(TREE)} e ${fwd(dir)} & sleep 45' & exit`], { ...scrubbed, SWARM_LEAF: "1", CORRELATION_ID: corr });
    start(process.execPath, [TREE, "e", noMarker], scrubbed);
    start(process.execPath, [TREE, "e", otherLeaf], { ...scrubbed, SWARM_LEAF: "1", CORRELATION_ID: `${corr}-other` });
    await until(() => pidOf(dir, "e") && pidOf(noMarker, "e") && pidOf(otherLeaf, "e"), "the three nodes to come up");
    const [mine, stranger, sibling] = [pidOf(dir, "e"), pidOf(noMarker, "e"), pidOf(otherLeaf, "e")];
    await until(() => !alive(leaf.pid), "the leaf's own shell to exit");
    ok(alive(mine), "the backgrounded node outlives the leaf's shell");
    const r = reapLeaves([{ id: "leaf", pid: leaf.pid, startedMs, corr }]);
    equal(r.failure, null, JSON.stringify(r.failure));
    await sleep(500);
    ok(!alive(mine), "the backgrounded node carried the marker and is gone");
    ok(alive(stranger), "a node with no marker lives");
    ok(alive(sibling), "a node carrying another leaf's CORRELATION_ID lives");
  } finally {
    for (const pid of [...[dir, noMarker, otherLeaf].map((d) => pidOf(d, "e")), ...spawned.map((c) => c.pid)].filter(Boolean)) spawnSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore", windowsHide: true });
    for (const d of [dir, noMarker, otherLeaf]) rmSync(d, { recursive: true, force: true });
  }
});
