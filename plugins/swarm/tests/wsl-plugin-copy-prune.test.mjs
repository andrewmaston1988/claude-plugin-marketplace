// Bounded retention for WSL plugin copies: the keep-set survives, superseded and
// abandoned copies are pruned.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { newestFirst, newestPendingFirst } from "../src/wsl/plugin-copy.mjs";
import {
  COMPLETE, PENDING as PENDING_FILE, ensureCompleting, ensureDeclining, fixtures, pendingPath, pidIsGone,
  readPendingOrNull, rewritePending, spawnAlive, stayingAliveFixture, waitFor,
} from "./helpers/plugin-copy-fixture.mjs";

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Make one pending copy demonstrably older than the next, on whichever clock the pruner reads.
function agePending(copy) {
  rewritePending(copy, { attempt: 1000 });
  const old = new Date(1_000_000);
  utimesSync(copy, old, old);
  utimesSync(pendingPath(copy), old, old);
}

function writeLiveLock(fetchDir) {
  const start = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  const lstart = start.status === 0 ? start.stdout.trim().replace(/\s+/g, " ") : "";
  mkdirSync(join(fetchDir, "lock"), { recursive: true });
  writeFileSync(join(fetchDir, "lock", "pid"), `pid=${process.pid}\nstart=${lstart}\nattempt=${nowSeconds()}\n`);
}

function writeDeadLock(fetchDir) {
  const dead = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  mkdirSync(join(fetchDir, "lock"), { recursive: true });
  writeFileSync(join(fetchDir, "lock", "pid"), `pid=${dead.pid}\nstart=gone\nattempt=${nowSeconds()}\n`);
}

test("the newest pending copy survives while an older pending copy is pruned", () => {
  const a = fixtures();
  const b = fixtures();
  const c = fixtures();
  const root = a.root;
  const older = ensureDeclining(a.src, "1.0.0", root);
  agePending(older.copy);
  ensureDeclining(b.src, "1.0.1", root);
  ensureCompleting(c.src, "1.0.2", root);

  deepEqual(readdirSync(root).sort(), ["1.0.1", "1.0.2"]);
  ok(existsSync(join(root, "1.0.1", PENDING_FILE)));
  ok(existsSync(join(root, "1.0.2", COMPLETE)));
});

test("a pending copy whose fetch holds a live lock survives pruning", () => {
  const a = fixtures();
  const b = fixtures();
  const c = fixtures();
  const root = a.root;
  const older = ensureDeclining(a.src, "1.0.0", root);
  agePending(older.copy);
  writeLiveLock(readPendingOrNull(older.copy).fetchDir);
  ensureDeclining(b.src, "1.0.1", root);
  ensureCompleting(c.src, "1.0.2", root);

  deepEqual(readdirSync(root).sort(), ["1.0.0", "1.0.1", "1.0.2"]);
});

test("a superseded pending identity whose fetch owner was killed is pruned", () => {
  const a = fixtures();
  const b = fixtures();
  const c = fixtures();
  const root = a.root;
  const older = ensureDeclining(a.src, "1.0.0", root);
  agePending(older.copy);
  writeDeadLock(readPendingOrNull(older.copy).fetchDir);
  ensureDeclining(b.src, "1.0.1", root);
  ensureCompleting(c.src, "1.0.2", root);

  deepEqual(readdirSync(root).sort(), ["1.0.1", "1.0.2"]);
});

test("an older complete copy with a live engine or shim process survives until it exits", { skip: process.platform === "win32", timeout: 30_000 }, async () => {
  const a = stayingAliveFixture();
  const b = fixtures();
  const c = fixtures();
  const d = fixtures();
  const root = a.root;
  const old = ensureCompleting(a.src, "1.0.0", root).copy;

  const engine = spawnAlive(join(old, "scripts", "swarm.mjs"));
  const shim = spawnAlive(join(old, "bin", "swarm.mjs"));
  try {
    for (const [child, script] of [[engine, join(old, "scripts", "swarm.mjs")], [shim, join(old, "bin", "swarm.mjs")]]) {
      ok(await waitFor(() => {
        try { return readFileSync(`/proc/${child.pid}/cmdline`, "utf8").includes(script); } catch { return false; }
      }), `the runner is live for ${script}`);
    }

    ensureCompleting(b.src, "1.0.1", root);
    ensureCompleting(c.src, "1.0.2", root);

    ok(existsSync(old), "a live engine or shim keeps its copy");
  } finally {
    for (const child of [engine, shim]) {
      child.kill();
      await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 5000))]);
    }
  }
  ok(await waitFor(() => pidIsGone(engine.pid) && pidIsGone(shim.pid)), "the runners exited");

  ensureCompleting(d.src, "1.0.3", root);
  equal(existsSync(old), false, "the copy is pruned on the next pass after its last process exits");
});

// The spawn happens before the fetcher can create its lock. A concurrent prune must not
// read that absent lock as "no fetch" and delete the tree mid-download.
test("a just-spawned pending copy survives pruning before its fetcher creates the lock", () => {
  const a = fixtures();
  const b = fixtures();
  const root = a.root;
  const fresh = ensureDeclining(a.src, "1.0.0", root);
  const record = readPendingOrNull(fresh.copy);
  ok(!existsSync(join(record.fetchDir, "lock")), "the declining stub wrote no lock");
  ensureDeclining(b.src, "1.0.1", root);
  ok(existsSync(fresh.copy), "an absent lock inside the initialization window is not proof the fetch is gone");
});

test("the prune comparators tolerate an entry that vanished after the listing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-prune-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const here = join(dir, "here");
  mkdirSync(here);
  const gone = join(dir, "gone");
  equal(typeof newestFirst(here, gone), "number", "a missing entry sorts, it does not throw");
  equal(typeof newestFirst(gone, here), "number");
  ok(Number.isFinite(newestPendingFirst(here, gone)));
  ok(Number.isFinite(newestPendingFirst(gone, here)));
});
