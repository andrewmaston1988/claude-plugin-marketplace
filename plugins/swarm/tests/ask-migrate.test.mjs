import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, rejects } from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { askLeaf } from "../src/ask.mjs";
import { swarmHome } from "../src/config.mjs";
import { claimEngine } from "../src/engine-lock.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { readResult } from "../src/results.mjs";
import { fakeSpawnFactory, makeIo, STREAM } from "./helpers/fake-io.mjs";
import { CFG, setup } from "./helpers/ask-fixture.mjs";

// `ask` claims the same resultsDir a run does and `claimEngine` mkdirs it, so an ask that
// starts while `swarm migrate-home` holds the home lease could create a run dir inside a
// root being renamed. The lease is checked before the claim (nothing is created) and again
// after it (the second check closes the race).
test("askLeaf: a live .migrate.lock refuses before any engine claim", async () => {
  const dir = setup();
  const home = swarmHome();
  const lock = join(home, ".migrate.lock");
  mkdirSync(home, { recursive: true });
  writeFileSync(lock, `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
  try {
    const spawn = fakeSpawnFactory(() => ({ output: STREAM }));
    await rejects(
      () => askLeaf({ resultsDir: dir, taskId: "leaf", question: "?", cfg: CFG, io: makeIo(spawn) }),
      /migrate-home.*\.migrate\.lock/,
    );
    equal(spawn.calls.length, 0, "no provider call may start under a live migration lease");
    equal(existsSync(join(dir, "engine.lock")), false, "no engine claim may be taken under a live migration lease");
  } finally {
    rmSync(lock, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("askLeaf: a .migrate.lock that lands after the engine claim refuses, releases, and keeps the run intact", async () => {
  const dir = setup();
  const home = swarmHome();
  const lock = join(home, ".migrate.lock");
  mkdirSync(home, { recursive: true });
  try {
    let claimed = false;
    // The race: the lease is absent for the first check, then the mover takes it while this
    // ask holds the engine claim. Only the post-claim re-read can catch it.
    const claimThenMigrate = (resultsDir, opts) => {
      const r = claimEngine(resultsDir, opts);
      if (r.ok) {
        claimed = true;
        writeFileSync(lock, `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
      }
      return r;
    };
    await rejects(
      () => askLeaf({
        resultsDir: dir, taskId: "leaf", question: "?", cfg: CFG, io: makeIo(fakeSpawnFactory(() => ({ output: STREAM }))),
        _claimEngine: claimThenMigrate,
      }),
      /migrate-home.*\.migrate\.lock/,
    );
    equal(claimed, true, "the engine claim must have been taken before the second check");
    equal(existsSync(join(dir, "engine.lock")), false, "the refused claim must be released");
    equal(readResult(dir, "leaf").output, "original finding", "the pre-existing run and its results must survive");
    ok(existsSync(join(dir, "results", "leaf.json")), "nothing may be recursively deleted on refusal");
  } finally {
    rmSync(lock, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
