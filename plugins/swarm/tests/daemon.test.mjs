import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  writePid, readPid, clearPid, isAlive, firewallHint, pidPath,
  isStale, blocksStart, bindFailureRecordAction, hostTrustHint,
  logWrite, ensureTls, certStatus,
} from "./helpers/serve-rust-bridge.mjs";

const tmpHome = () => mkdtempSync(join(tmpdir(), "swarm-home-"));

test("pid record: write/read round trip keeps every field; atomic (no .tmp left); clear is idempotent", () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-pid-"));
  try {
    assert.equal(readPid(home), null);
    writePid(home, { pid: 4321, port: 7331, version: "0d6f126", startedMs: 1757308800000 });
    assert.deepEqual(readPid(home), { pid: 4321, port: 7331, version: "0d6f126", startedMs: 1757308800000 });
    assert.ok(!readdirSync(home).some((f) => f.endsWith(".tmp")));
    clearPid(home);
    assert.equal(readPid(home), null);
    clearPid(home);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("pid record: bare-integer back-compat and garbage reads as null", () => {
  const home = tmpHome();
  try {
    writeFileSync(pidPath(home), "12345\n", "utf8");
    assert.deepEqual(readPid(home), { pid: 12345 });
    writeFileSync(pidPath(home), "not-json\n", "utf8");
    assert.equal(readPid(home), null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("isAlive: current pid is alive, 0 is not", () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(0), false);
});

test("isStale and blocksStart: current version blocks, stale version takes over", () => {
  const cur = { pid: 4321, version: "0.3.0" };
  assert.equal(isStale(cur, "0.3.0"), false);
  assert.equal(isStale(cur, "0.4.0"), true);
  assert.equal(blocksStart(cur, "0.3.0", 9999, true), true);
  assert.equal(blocksStart(cur, "0.4.0", 9999, true), false);
  assert.equal(blocksStart(cur, "0.3.0", 4321, true), false);
  assert.equal(blocksStart(cur, "0.3.0", 9999, false), false);
});

test("bindFailureRecordAction: restores live predecessor, clears dead predecessor, leaves foreign owner", () => {
  const mine = { pid: 200, version: "0.4.0" };
  const prev = { pid: 100, version: "0.3.0", listening: true };
  const r1 = bindFailureRecordAction(mine, prev, 200, true);
  assert.equal(r1.action, "restore");
  assert.equal(r1.record.pid, 100);
  assert.equal(r1.record.listening, false);
  assert.equal(bindFailureRecordAction(mine, prev, 200, false).action, "clear");
  assert.equal(bindFailureRecordAction({ pid: 300 }, prev, 200, true).action, "leave");
});

test("hostTrustHint and firewallHint format platform guidance", () => {
  assert.ok(hostTrustHint("/tmp/ca.crt").includes("/tmp/ca.crt"));
  assert.ok(firewallHint(7331).includes("7331"));
});

test("DaemonLog rotates once past maxBytes", () => {
  const dir = tmpHome();
  try {
    logWrite(dir, "start", { msg: "a".repeat(80) }, { maxBytes: 100 });
    logWrite(dir, "next", { msg: "b".repeat(80) }, { maxBytes: 100 });
    const files = readdirSync(dir);
    assert.ok(files.includes("dashboard.log"));
    assert.ok(files.includes("dashboard.log.1"));
    assert.ok(readFileSync(join(dir, "dashboard.log"), "utf8").includes("\"next\""));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TLS round-trip via ensureTls and certStatus", () => {
  const home = tmpHome();
  const now = Date.UTC(2026, 5, 1);
  try {
    assert.equal(certStatus({ home, names: ["box.local"], now }).status, "fail");
    const tls = ensureTls({ home, names: ["box.local"], now });
    assert.equal(tls.caCreated, true);
    assert.equal(tls.leafIssued, true);
    assert.equal(certStatus({ home, names: ["box.local"], now }).status, "pass");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
