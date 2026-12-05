import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isOnPath, providerProblems, refuseUnplaceableProviders } from "../src/provider-host-check.mjs";
import { isValidated, markValidated, validationKey } from "../src/validated.mjs";
import { resultPath } from "../src/results.mjs";
import { taskKey } from "../src/task-key.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";

const cfg = {};
const planSeating = (provider) => ({ tasks: [{ id: "t", provider }] });

async function withEnv(vars, fn) {
  const saved = Object.keys(vars).map((k) => [k, process.env[k]]);
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const failingProbe = { probe: async () => ({ ok: false, detail: "endpoint http://localhost:11434 is unreachable" }), onPath: () => true };

test("a seated provider whose probe fails is refused with the host hint", async () => {
  const errs = await withEnv({ WSL_DISTRO_NAME: undefined }, () => providerProblems(planSeating("ollama"), cfg, failingProbe));
  match(errs[0], /provider 'ollama' cannot dispatch on this machine \(.+\): endpoint .* unreachable — install it here, or set "host": "windows" on the manifest/);
});

test("in a distro the refusal sends the operator to a Windows session, which alone can take host windows", async () => {
  const errs = await withEnv({ WSL_DISTRO_NAME: "my-distro" }, () => providerProblems(planSeating("ollama"), cfg, failingProbe));
  match(errs[0], /\(wsl:my-distro\): .* — install it in this distro, or dispatch from a Windows session with "host": "windows" on the manifest/);
});

test("a Cursor seat or fallback dispatches when its probe passes and its install resolves", async () => {
  const plan = { tasks: [{ id: "t", provider: "claude", fallbackProvider: "cursor" }] };
  const errs = await providerProblems(plan, cfg, { probe: async () => ({ ok: true }), onPath: () => true, resolveCursor: () => ({}) });
  deepEqual(errs, []);
});

test("in a distro a missing Cursor install is refused with the distro install named", async () => {
  const plan = { tasks: [{ id: "t", provider: "cursor" }] };
  const resolveCursor = () => { throw new Error("Cursor agent not found under /x — install the Cursor Agent CLI"); };
  const errs = await withEnv({ WSL_DISTRO_NAME: "my-distro" }, () => providerProblems(plan, cfg, { probe: async () => ({ ok: true }), onPath: () => true, resolveCursor }));
  equal(errs.length, 1);
  match(errs[0], /provider 'cursor' cannot dispatch on this machine \(wsl:my-distro\): Cursor agent not found .* — install it in this distro, or dispatch from a Windows session/);
});

test("a composed child's seats are checked with the parent's", async () => {
  const plan = { tasks: [{ id: "parent", childPlan: { tasks: [{ id: "c", provider: "codex" }] } }] };
  const errs = await providerProblems(plan, cfg, { probe: async () => ({ ok: true }), onPath: () => false });
  match(errs[0], /provider 'codex' .*'codex' is not on PATH/);
});

test("a leaf a resume reuses is not probed: only the dispatching set seats a provider", async () => {
  let probed = 0;
  const plan = { tasks: [{ id: "done", provider: "ollama" }, { id: "again", provider: "claude" }], digest: null };
  const errs = await providerProblems(plan, cfg, { probe: async () => { probed++; return { ok: false, detail: "down" }; }, dispatching: new Set(["again"]) });
  deepEqual(errs, []);
  equal(probed, 0);
});

test("codex off PATH is refused even when its probe passes", async () => {
  const errs = await providerProblems(planSeating("codex"), cfg, { probe: async () => ({ ok: true }), onPath: () => false });
  match(errs[0], /'codex' is not on PATH/);
});

test("a claude task whose fallback is codex is refused when codex is off PATH", async () => {
  const plan = { tasks: [{ id: "t", provider: "claude", fallbackProvider: "codex" }] };
  const errs = await providerProblems(plan, cfg, { probe: async () => ({ ok: true }), onPath: () => false });
  equal(errs.length, 1);
  match(errs[0], /provider 'codex' cannot dispatch on this machine .*'codex' is not on PATH/);
});

test("a Claude-only plan probes nothing", async () => {
  let probed = 0;
  deepEqual(await providerProblems(planSeating("claude"), cfg, { probe: async () => { probed++; return { ok: true }; } }), []);
  equal(probed, 0);
});

test("isOnPath finds a file in a directory on PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-onpath-"));
  try {
    writeFileSync(join(dir, "swarm-probe-tool"), "");
    equal(isOnPath("swarm-probe-tool", { env: { PATH: dir } }), true);
    equal(isOnPath("swarm-missing-tool", { env: { PATH: dir } }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a path map the refusal is skipped and an existing validated marker stays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-refuse-"));
  try {
    const manifest = join(dir, "manifest.json");
    writeFileSync(manifest, "{}");
    const plan = { manifestFiles: [manifest], tasks: [{ id: "t", provider: "codex" }] };
    markValidated(plan, null);
    const errs = [];
    const refused = await withEnv({ SWARM_PATH_MAP: undefined, PATH: dir }, () =>
      refuseUnplaceableProviders(plan, cfg, (msg) => errs.push(msg), null));
    equal(refused, false);
    deepEqual(errs, []);
    equal(isValidated(validationKey(plan.manifestFiles, null)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("under a path map a seated provider off PATH is reported and clears the validated marker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-refuse-"));
  try {
    const manifest = join(dir, "manifest.json");
    writeFileSync(manifest, "{}");
    const plan = { manifestFiles: [manifest], tasks: [{ id: "t", provider: "codex" }] };
    const map = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: "/home/ubuntu/code/repo" }] });
    markValidated(plan, null);
    const errs = [];
    const refused = await withEnv({ SWARM_PATH_MAP: map, PATH: dir }, () =>
      refuseUnplaceableProviders(plan, cfg, (msg) => errs.push(msg), null));
    equal(refused, true);
    match(errs.join("\n"), /provider 'codex' cannot dispatch on this machine .*'codex' is not on PATH/);
    equal(isValidated(validationKey(plan.manifestFiles, null)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The resume filter at its production call site: a leaf the resume reuses is not seated again.
async function refusalOnResume(prior) {
  const dir = mkdtempSync(join(tmpdir(), "swarm-refuse-"));
  try {
    const task = { id: "t", provider: "codex" };
    const plan = { resultsDir: dir, manifestFiles: [join(dir, "manifest.json")], tasks: [task] };
    writeFileSync(plan.manifestFiles[0], "{}");
    mkdirSync(join(dir, "results"));
    writeFileSync(resultPath(dir, "t"), JSON.stringify({ id: "t", provider: "codex", key: taskKey(task), ...prior }));
    const map = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: "/home/ubuntu/code/repo" }] });
    const errs = [];
    const refused = await withEnv({ SWARM_PATH_MAP: map, PATH: dir }, () =>
      refuseUnplaceableProviders(plan, cfg, (msg) => errs.push(msg), null));
    return { refused, errs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("under a path map a resume that reuses the unplaceable leaf's result is not refused", async () => {
  const { refused, errs } = await refusalOnResume({ ok: true });
  equal(refused, false);
  deepEqual(errs, []);
});

test("under a path map a resume that re-runs the unplaceable leaf is refused", async () => {
  const { refused, errs } = await refusalOnResume({ ok: false });
  equal(refused, true);
  match(errs.join("\n"), /provider 'codex' cannot dispatch on this machine/);
});

test("validate under a path map refuses an unplaceable provider, exits 1, and revokes the earlier pass", async () => {
  const dir = tmp();
  try {
    const manifest = join(dir, "plan.json");
    writeFileSync(manifest, JSON.stringify({ resultsDir: "out", tasks: [{ id: "a", prompt: "x", provider: "codex", model: "gpt-6-luna" }] }));
    const env = { SWARM_HOME: join(dir, "home") };
    const config = { providers: { codex: { enabled: true, path: join(dir, "no-such-codex"), allowedRoots: [dir] } } };
    const passed = await runCliInProcess(["validate", manifest], { cwd: dir, env: { ...env, SWARM_PATH_MAP: undefined }, config });
    equal(passed.status, 0, passed.stdout + passed.stderr);
    const map = JSON.stringify({ entries: [{ logical: dir, physical: dir }] });
    const refused = await runCliInProcess(["validate", manifest], { cwd: dir, env: { ...env, SWARM_PATH_MAP: map }, config });
    equal(refused.status, 1, refused.stdout + refused.stderr);
    match(refused.stderr, /manifest validation failed:\r?\n {2}- provider 'codex' cannot dispatch/);
    const run = await runCliInProcess(["run", manifest], { cwd: dir, env: { ...env, SWARM_PATH_MAP: undefined }, config });
    equal(run.status, 1, run.stdout + run.stderr);
    match(run.stderr, /validate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
