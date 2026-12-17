import "./helpers/isolate-home.mjs";
// The mutation fence over the real results writers and tree records. These tests bind a
// claim by hand, displace the canonical `engine.lock` the way a successor would, and prove
// the writer throws `EngineClaimLost` with the bytes on disk unchanged.
import { test } from "node:test";
import { equal, ok, throws, rejects } from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  bindEngineClaim, unbindEngineClaim, EngineClaimLost, EngineMutationBusy, mutationLockPath,
} from "../src/engine-claim-guard.mjs";
import {
  initResultsDir, resultPath, writeResult, writeSummary, writeManifestSnapshot, writeDigestMd,
} from "../src/results.mjs";
import {
  prepareIsolation, removeTreeRecord, sweepDeadTreeRecords, treeRecordPath, writeTreeRecord,
} from "../src/worktree.mjs";

import { DEAD_OWNER, writeMutexLine } from "./helpers/engine-fence-fixture.mjs";

const DISPLACED_PID = 999_998;

const fenceDir = () => mkdtempSync(join(tmpdir(), "swarm-fence-"));

function bindClaim(dir, pid = process.pid) {
  const path = join(dir, "engine.lock");
  const line = `${new Date().toISOString()} ${pid}`;
  writeFileSync(path, `${line}\n`);
  bindEngineClaim(dir, { path, ino: statSync(path).ino ?? null, line });
}

function displaceClaim(dir) {
  writeFileSync(join(dir, "engine.lock"), `${new Date().toISOString()} ${DISPLACED_PID}\n`);
}

test("fence: a displaced claim refuses every results writer and writes nothing", () => {
  const dir = fenceDir();
  try {
    initResultsDir(dir);
    bindClaim(dir);
    displaceClaim(dir);
    throws(() => writeResult(dir, "a", { id: "a", ok: true }), EngineClaimLost);
    throws(() => writeSummary(dir, { started: "2026-07-11T10:00:00Z" }), EngineClaimLost);
    throws(() => writeManifestSnapshot(dir, { resultsDir: dir }), EngineClaimLost);
    throws(() => writeDigestMd(dir, "body"), EngineClaimLost);
    equal(existsSync(resultPath(dir, "a")), false, "a result must not land under a lost claim");
    equal(existsSync(join(dir, "summary.json")), false, "a summary must not land under a lost claim");
    equal(existsSync(join(dir, "manifest.json")), false, "a manifest must not land under a lost claim");
    equal(existsSync(join(dir, "digest.md")), false, "a digest must not land under a lost claim");
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: initResultsDir refuses a displaced claim before creating the skeleton", () => {
  const dir = fenceDir();
  try {
    bindClaim(dir);
    displaceClaim(dir);
    throws(() => initResultsDir(dir), EngineClaimLost);
    equal(existsSync(join(dir, "results")), false);
    equal(existsSync(join(dir, ".gitignore")), false);
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: a tree record displaced between its temp write and rename never lands", () => {
  const dir = fenceDir();
  try {
    initResultsDir(dir);
    bindClaim(dir);
    // What a successor that took the canonical claim would have committed.
    const successor = JSON.stringify({ name: "impl", path: "/successor/tree", state: "ready" }, null, 2) + "\n";
    mkdirSync(join(dir, "trees"), { recursive: true });
    writeFileSync(treeRecordPath(dir, "impl"), successor);

    throws(() => writeTreeRecord(dir, { name: "impl", path: "/mine/tree", state: "ready" }, {
      pause: () => displaceClaim(dir),
    }), EngineClaimLost);
    equal(readFileSync(treeRecordPath(dir, "impl"), "utf8"), successor,
      "the successor's record bytes must survive the displaced writer");
    equal(readdirSync(join(dir, "trees")).filter((n) => n.includes(".tmp.")).length, 0,
      "the displaced writer must unlink its private temp");
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

// A swept tree whose record delete meets a fence held past its wait must not leave the
// record behind forever: the run-end sweep retries it and reports what is left.
test("fence: a record cleanup deferred past a busy fence is retried and dropped", () => {
  const dir = fenceDir();
  try {
    initResultsDir(dir);
    bindClaim(dir);
    writeTreeRecord(dir, { name: "impl", path: "/gone/tree", state: "ready" });
    writeMutexLine(dir, { pid: DEAD_OWNER, host: "other-host", ageMs: 0 });
    let busy = null;
    try { removeTreeRecord(dir, "impl", { path: "/gone/tree", waitMs: 20 }); } catch (e) { busy = e; }
    ok(busy instanceof EngineMutationBusy, `the fence refuses the delete: ${busy}`);
    rmSync(mutationLockPath(dir));
    equal(sweepDeadTreeRecords(dir, { waitMs: 20 }).length, 0, "the retry drops the record once the fence is free");
    equal(existsSync(treeRecordPath(dir, "impl")), false);
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: the creating write-ahead is fenced like the ready record", () => {
  const dir = fenceDir();
  try {
    initResultsDir(dir);
    bindClaim(dir);
    displaceClaim(dir);
    throws(() => writeTreeRecord(dir, { name: "impl", path: "/mine/tree", state: "creating" }), EngineClaimLost);
    equal(existsSync(treeRecordPath(dir, "impl")), false,
      "no write-ahead record may land under a lost claim");
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: prepareIsolation refuses to cut a tree under a displaced claim", async () => {
  const dir = fenceDir();
  try {
    initResultsDir(dir);
    bindClaim(dir);
    displaceClaim(dir);
    await rejects(
      prepareIsolation({ id: "impl", originalCwd: dir, cwd: dir }, {}, dir, { addTimeoutMs: 5_000, base: "0000000" }),
      EngineClaimLost,
    );
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});
