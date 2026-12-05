import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claimEngine, readEngineLock, engineLockPath, lockRefusal } from "../src/engine-lock.mjs";
import { touchHeartbeat } from "../src/results.mjs";
import { hostId } from "../src/wsl/paths.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "swarm-lock-host-"));
const OWNER_PID = 4242;
const DEAD_PID = 999_999;
const FOREIGN_HOST = `${hostId()}-elsewhere`;

function writeHostedLock(dir, pid, host) {
  writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${pid} ${host}\n`);
}

function writeStaleHeartbeat(dir, pid) {
  touchHeartbeat(dir, new Date().toISOString(), pid);
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "heartbeat"), old, old);
}

test("a fresh foreign-host lock with no heartbeat is live, not stale", () => {
  const dir = tmp();
  try {
    writeHostedLock(dir, OWNER_PID, FOREIGN_HOST);
    let probed = false;
    const r = claimEngine(dir, { heartbeatMs: 5000, _isAlive: () => { probed = true; return false; } });
    equal(r.ok, false, "a foreign owner between its claim and its first heartbeat is still starting up");
    equal(r.pid, OWNER_PID);
    equal(probed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a foreign-host lock with no heartbeat is taken over once its own age passes the bound", () => {
  const dir = tmp();
  try {
    writeHostedLock(dir, OWNER_PID, FOREIGN_HOST);
    const old = new Date(Date.now() - 60_000);
    utimesSync(engineLockPath(dir), old, old);
    const r = claimEngine(dir, { heartbeatMs: 5000, _isAlive: () => true });
    equal(r.ok, true, "a foreign lock with no heartbeat, aged past 3 heartbeats, is abandoned");
    equal(readEngineLock(dir).pid, process.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh foreign-host lock beside an old heartbeat is live", () => {
  const dir = tmp();
  try {
    writeHostedLock(dir, OWNER_PID, FOREIGN_HOST);
    writeStaleHeartbeat(dir, OWNER_PID);
    let probed = false;
    const r = claimEngine(dir, { heartbeatMs: 50, _isAlive: () => { probed = true; return false; } });
    equal(r.ok, false, "a heartbeat left by an earlier run in this dir must not make a fresh foreign lock stale");
    equal(r.pid, OWNER_PID);
    equal(probed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a foreign-host lock with a fresh heartbeat is live and its pid is never probed", () => {
  const dir = tmp();
  try {
    writeHostedLock(dir, OWNER_PID, FOREIGN_HOST);
    touchHeartbeat(dir, new Date().toISOString(), OWNER_PID);
    let probed = false;
    const r = claimEngine(dir, { heartbeatMs: 5000, _isAlive: () => { probed = true; return false; } });
    equal(r.ok, false);
    equal(probed, false, "a pid from another host is not a process on this host, so it must not be probed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a foreign-host lock with a stale heartbeat is claimable", () => {
  const dir = tmp();
  try {
    writeHostedLock(dir, OWNER_PID, FOREIGN_HOST);
    const old = new Date(Date.now() - 60_000);
    utimesSync(engineLockPath(dir), old, old);
    writeStaleHeartbeat(dir, OWNER_PID);
    const r = claimEngine(dir, { heartbeatMs: 50, _isAlive: () => true });
    equal(r.ok, true, "with no fresh heartbeat the foreign owner is gone, whatever its pid says");
    equal(readEngineLock(dir).pid, process.pid);
    equal(readEngineLock(dir).host, hostId(), "the new claim records this host");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a host containing a space is read whole, not cut at the space", () => {
  const dir = tmp();
  try {
    writeHostedLock(dir, OWNER_PID, "wsl:Ubuntu 22");
    const owner = readEngineLock(dir);
    equal(owner.pid, OWNER_PID);
    equal(owner.host, "wsl:Ubuntu 22");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refusal names the host of a foreign owner beside its pid", () => {
  const dir = tmp();
  try {
    writeHostedLock(dir, OWNER_PID, "wsl:my-distro");
    equal(lockRefusal(dir, OWNER_PID, "running").includes(`(pid ${OWNER_PID} on wsl:my-distro)`), true);
    writeHostedLock(dir, OWNER_PID, hostId());
    equal(lockRefusal(dir, OWNER_PID, "running").includes(`(pid ${OWNER_PID})`), true, "a same-host owner names only its pid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a legacy two-token lock is foreign on a WSL engine, so its pid is never probed", () => {
  const dir = tmp();
  try {
    writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${OWNER_PID}\n`);
    let probed = false;
    const refused = claimEngine(dir, { heartbeatMs: 50, _hostId: () => "wsl:my-distro", _isAlive: () => { probed = true; return false; } });
    equal(refused.ok, false, "a fresh legacy lock may belong to Windows, so a WSL engine must not take it");
    equal(refused.pid, OWNER_PID);
    equal(probed, false, "a Windows pid is not a process on this WSL host");
    const old = new Date(Date.now() - 60_000);
    utimesSync(engineLockPath(dir), old, old);
    const taken = claimEngine(dir, { heartbeatMs: 50, _hostId: () => "wsl:my-distro", _isAlive: () => true });
    equal(taken.ok, true, "an aged legacy lock with no heartbeat is abandoned on a WSL engine");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a legacy two-token lock parses host null and keeps the old rule", () => {
  const dir = tmp();
  try {
    writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${OWNER_PID}\n`);
    equal(readEngineLock(dir).host, null);
    const refused = claimEngine(dir, { heartbeatMs: 50, _hostId: () => "win32:test-host", _isAlive: () => true });
    equal(refused.ok, false, "a live legacy owner is still refused");
    equal(refused.pid, OWNER_PID);
    writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${DEAD_PID}\n`);
    const taken = claimEngine(dir, { heartbeatMs: 50, _hostId: () => "win32:test-host", _isAlive: () => false });
    equal(taken.ok, true, "a dead legacy owner with no heartbeat is still taken over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
