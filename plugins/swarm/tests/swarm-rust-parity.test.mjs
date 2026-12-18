import "./helpers/isolate-home.mjs";
// Black-box CLI parity suite (Stage 4A).
// Enforces zero imports from ../src/, ../scripts/, or ../hooks/ so the exact
// same tests run against both the Rust binary (SWARM_CLI_BIN=auto) and the
// Node baseline (SWARM_CLI_BIN unset or "node").
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_ROOT, rustBinary } from "./helpers/rust-bin.mjs";

const NODE_CLI = join(PLUGIN_ROOT, "scripts", "swarm.mjs");
const USE_RUST = Boolean(process.env.SWARM_CLI_BIN && process.env.SWARM_CLI_BIN !== "node");

function runCli(args, { cwd, state, extraEnv = {} }) {
  const env = { ...process.env, SWARM_HOME: state, SWARM_IMPL_TRACE: "1", ...extraEnv };
  if (USE_RUST) {
    const bin = rustBinary();
    return spawnSync(
      bin,
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", state, ...args],
      { cwd, env, encoding: "utf8", windowsHide: true },
    );
  }
  return spawnSync(process.execPath, [NODE_CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
}

function makeFixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-parity-")));
  const repo = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  writeFileSync(
    join(state, "config.json"),
    JSON.stringify({
      allowedRoots: [repo.replace(/\\/g, "/")],
      providers: { claude: { enabled: true }, ollama: { enabled: false } },
    }),
  );
  return { root, repo, state };
}

test("parity suite imports no plugin internals (../src, ../scripts, ../hooks)", () => {
  const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const bad = self.match(/^\s*import\b.*["']\.\.\/(src|scripts|hooks)\//gm);
  assert.equal(bad, null, `forbidden internal imports: ${bad}`);
});

test("swarm run preview validates, expands args, prints contracts & estimate, and traces impl", () => {
  const { root, repo, state } = makeFixture();
  try {
    // Plant an output/-only history corpus sample
    const histRun = join(state, "output", "proj", "prev-1");
    mkdirSync(histRun, { recursive: true });
    writeFileSync(
      join(histRun, "summary.json"),
      JSON.stringify({
        tasks: [
          {
            id: "scan",
            state: "ok",
            provider: "claude",
            model: "claude-sonnet-4-6",
            tokens: { input: 2000, output: 1000, cacheCreation: 0, cacheRead: 5000 },
            costUsd: 0.25,
          },
        ],
      }),
    );

    const manifest = join(repo, "audit.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        goal: "Audit {{args.area}}",
        tasks: [
          {
            id: "scan",
            provider: "claude",
            model: "claude-sonnet-4-6",
            prompt: "Inspect {{args.area}}",
            returns: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  file: { type: "string" },
                  line: { type: "integer" },
                  quote: { type: "string" },
                },
                required: ["file", "line", "quote"],
              },
            },
          },
          {
            id: "count",
            after: ["scan"],
            compute: "length(deps['scan'])",
          },
        ],
      }),
    );

    const res = runCli(["run", manifest, "--args", '{"area":"auth"}', "--resolved"], {
      cwd: repo,
      state,
    });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    if (USE_RUST) {
      assert.match(res.stderr, /swarm-impl: rust run:preview/);
    }
    assert.match(res.stdout, /manifest OK: 2 task\(s\)/);
    assert.match(res.stdout, /returns validated: scan/);
    assert.match(res.stdout, /citations verified mechanically: scan/);
    assert.match(res.stdout, /estimated ~3k tokens · ~\$0\.25/);
    assert.match(res.stdout, /resultsDir:/);
    assert.match(res.stdout, /resolved manifest:/);
    assert.match(res.stdout, /Inspect auth/);
    assert.match(res.stdout, /confirm: swarm run .* --confirm [0-9a-f]{12}/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("swarm run preview refuses invalid manifests (retired isolation key & dependency cycle)", () => {
  const { root, repo, state } = makeFixture();
  try {
    const bad = join(repo, "bad.json");
    writeFileSync(
      bad,
      JSON.stringify({
        tasks: [
          {
            id: "a",
            provider: "claude",
            model: "claude-sonnet-4-6",
            prompt: "p",
            after: ["b"],
            isolation: "worktree",
          },
          {
            id: "b",
            provider: "claude",
            model: "claude-sonnet-4-6",
            prompt: "p",
            after: ["a"],
          },
        ],
      }),
    );
    const res = runCli(["run", bad], { cwd: repo, state });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /isolation was removed/);
    assert.match(res.stderr, /dependency cycle detected/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("swarm list parity works on empty and populated registries", () => {
  const { root, repo, state } = makeFixture();
  try {
    const empty = runCli(["list"], { cwd: repo, state });
    assert.equal(empty.status, 0);
    assert.match(empty.stdout, /no saved manifests/);

    const regDir = join(repo, ".swarm", "manifests");
    mkdirSync(regDir, { recursive: true });
    writeFileSync(
      join(regDir, "demo.json"),
      JSON.stringify({ goal: "Demo run", tasks: [{ id: "a", prompt: "hi", model: "sonnet" }] }),
    );
    const pop = runCli(["list"], { cwd: repo, state });
    assert.equal(pop.status, 0);
    assert.match(pop.stdout, /demo\s+\(local\)\s+Demo run/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
