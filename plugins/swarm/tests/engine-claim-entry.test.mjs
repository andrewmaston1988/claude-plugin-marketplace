// The engine-claim entry points: a run may not start while `swarm migrate-home`
// holds the home's `.migrate.lock`, and every results write the entry point owns —
// including `appendRunLog` — is fenced by the claim handle it keeps.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, throws } from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runCli, runCliAsync } from "./helpers/cli.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";
import { defaultResultsDir } from "../src/manifest.mjs";
import { realRepoToplevel } from "../src/manifest-leaf-guard.mjs";

const dispatchEnv = (env) => ({ ...env, SWARM_CONFIRMED: "1" });
const confirm = (manifest) => ["run", manifest, "--confirm", "test"];

function writeManifest(dir, body) {
  const manifest = join(dir, "plan.json");
  writeFileSync(manifest, JSON.stringify(body));
  return manifest;
}

// A foreign host with a fresh mtime is exactly the mover: the distro half judges
// it live, and so must a local run.
function writeMigrationLock(home) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".migrate.lock"), `${new Date().toISOString()} 999999 win32:otherhost\n`);
}

async function waitFor(check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`condition not met after ${timeoutMs} ms`);
}

const leafTask = { id: "a", prompt: "x", provider: "claude", model: "claude-haiku-4-5-20251001" };

test("cmdRun: a live .migrate.lock refuses before the resultsDir is created", () => {
  const dir = tmp();
  try {
    const home = join(dir, "home");
    const manifest = writeManifest(dir, { resultsDir: "out", tasks: [leafTask] });
    writeMigrationLock(home);
    const env = { SWARM_HOME: home, SWARM_SHIM_OUTPUT: "leaf-out" };
    const r = runCli(confirm(manifest), { cwd: dir, env: dispatchEnv(env) });
    equal(r.status, 1, r.stdout + r.stderr);
    ok(/migrate-home/.test(r.stderr), `the refusal must name the mover: ${r.stderr}`);
    equal(existsSync(join(dir, "out")), false, "a refused run must not create its resultsDir");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmdRun: a mover that takes the lock after the pre-check still refuses after claimEngine, leaving no skeleton", async () => {
  const dir = tmp();
  const barrierDir = join(dir, "barrier");
  mkdirSync(barrierDir, { recursive: true });
  let child;
  try {
    const home = join(dir, "home");
    // No explicit resultsDir: the engine derives <home>/output/<repo>/plan-1, whose
    // ancestors the refusal must clear so an empty `output/` skeleton cannot survive.
    const manifest = writeManifest(dir, { tasks: [leafTask] });
    // Resolve the dir exactly as the loader does — the git toplevel, not the raw tmp path.
    const resultsDir = defaultResultsDir(manifest, realRepoToplevel(dir) ?? dir, undefined, { home });
    const env = { SWARM_HOME: home, SWARM_SHIM_OUTPUT: "leaf-out", SWARM_TEST_ENGINE_BARRIER_DIR: barrierDir };
    child = runCliAsync(confirm(manifest), { cwd: dir, env: dispatchEnv(env) });
    // The barrier sits between the pre-check and claimEngine: the engine has read
    // the home, found no lock, and is paused. The mover lands in exactly that window.
    await waitFor(() => existsSync(barrierDir) && readdirSync(barrierDir).some((n) => n.endsWith(".ready")));
    writeMigrationLock(home);
    writeFileSync(join(barrierDir, "release"), "release\n");
    const r = await child;
    equal(r.status, 1, r.stdout + r.stderr);
    ok(/migrate-home/.test(r.stderr), `the second check must name the mover: ${r.stderr}`);
    equal(existsSync(resultsDir), false, "the run dir the claim created must be gone");
    equal(existsSync(join(home, "output")), false, "the claim's mkdir must be undone up to and including the results root");
  } finally {
    writeFileSync(join(barrierDir, "release"), "release\n");
    if (child) await child;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmdRun: a digest run holds its claim through the post-runPlan rewrite and releases it last", () => {
  const dir = tmp();
  try {
    const home = join(dir, "home");
    const manifest = writeManifest(dir, {
      resultsDir: "out",
      tasks: [leafTask],
      digest: { provider: "claude", model: "claude-haiku-4-5-20251001", instructions: "sum up" },
    });
    const env = { SWARM_HOME: home, SWARM_SHIM_OUTPUT: "digest-body" };
    const r = runCli(confirm(manifest), { cwd: dir, env: dispatchEnv(env) });
    equal(r.status, 0, r.stdout + r.stderr);
    const out = join(dir, "out");
    // The engine rewrites digest.md from the digest leaf's stored output after
    // `runPlan` returns. A guarded writer with an already-released claim throws
    // EngineClaimLost here; a 0 exit is the proof the entry point kept it bound.
    equal(readFileSync(join(out, "digest.md"), "utf8"), "digest-body\n");
    equal(existsSync(join(out, "engine.lock")), false, "the claim is released after the last write");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendRunLog: the bound claim fences the write, and a displaced claim leaves no bytes", async () => {
  const { claimEngine } = await import("../src/engine-lock.mjs");
  const { bindEngineClaim, unbindEngineClaim, EngineClaimLost } = await import("../src/engine-claim-guard.mjs");
  const { appendRunLog } = await import("../src/runlog-append.mjs");
  const dir = tmp();
  try {
    const out = join(dir, "out");
    mkdirSync(out, { recursive: true });
    const claimed = claimEngine(out);
    equal(claimed.ok, true, "fixture claim");
    bindEngineClaim(out, claimed.claim);
    try {
      appendRunLog(out, { ts: "1", event: "one" });
      ok(readFileSync(join(out, "run.log"), "utf8").includes('"event":"one"'));

      // A successor takes the canonical path: a different inode and a different line.
      writeFileSync(join(out, "engine.lock"), `${new Date().toISOString()} ${process.pid} other-host\n`);
      throws(() => appendRunLog(out, { ts: "2", event: "two" }), (e) => e instanceof EngineClaimLost);
      const log = readFileSync(join(out, "run.log"), "utf8");
      equal(log.includes('"event":"two"'), false, "no bytes of the displaced write may land");
    } finally {
      unbindEngineClaim(out);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
