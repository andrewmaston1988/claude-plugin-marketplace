import "./helpers/isolate-home.mjs";
// Cross-implementation parity + confirm-token handoff between Rust `run` preview
// and Node `run --confirm`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_ROOT, rustBinary } from "./helpers/rust-bin.mjs";
import { consumeToken, validationKey } from "../src/validated.mjs";

const NODE_CLI = join(PLUGIN_ROOT, "scripts", "swarm.mjs");

function normConfirm(text) {
  return text.replace(/--confirm [0-9a-f]{12,}/g, "--confirm <TOKEN>");
}

function setupFixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-rust-preview-")));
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
  const manifest = join(repo, "plan.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      goal: "Check {{args.target}}",
      tasks: [
        {
          id: "scan",
          provider: "claude",
          model: "claude-sonnet-4-6",
          prompt: "Inspect {{args.target}}",
        },
      ],
    }),
  );
  return { root, repo, state, manifest };
}

test("Rust run preview matches Node baseline and hands off a valid confirm token to Node", () => {
  const bin = rustBinary();
  const { root, repo, state, manifest } = setupFixture();
  try {
    const args = ["--args", '{"target":"parity"}', "--resolved"];
    const baseEnv = { ...process.env, SWARM_HOME: state, SWARM_IMPL_TRACE: "1" };

    const rustRes = spawnSync(
      bin,
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", state, "run", manifest, ...args],
      { cwd: repo, env: baseEnv, encoding: "utf8", windowsHide: true },
    );
    assert.equal(rustRes.status, 0, `rust failed:\n${rustRes.stdout}\n${rustRes.stderr}`);
    assert.match(rustRes.stderr, /swarm-impl: rust run:preview/);

    // Extract confirm token issued by Rust
    const m = rustRes.stdout.match(/--confirm ([0-9a-f]+)/);
    assert.ok(m, `expected --confirm token in Rust stdout:\n${rustRes.stdout}`);
    const rustToken = m[1];

    // Cross-implementation token handoff: Node's consumeToken MUST accept Rust's token once and refuse replay
    const prevHome = process.env.SWARM_HOME;
    process.env.SWARM_HOME = state;
    try {
      const key = validationKey([manifest], { target: "parity" });
      assert.equal(consumeToken(key, rustToken), true, "Node must accept Rust-issued confirm token");
      assert.equal(consumeToken(key, rustToken), false, "Node must refuse replay of spent confirm token");
    } finally {
      if (prevHome === undefined) delete process.env.SWARM_HOME;
      else process.env.SWARM_HOME = prevHome;
    }

    // Compare normalized stdout against Node baseline
    const nodeRes = spawnSync(process.execPath, [NODE_CLI, "run", manifest, ...args], {
      cwd: repo,
      env: baseEnv,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(nodeRes.status, 0, `node failed:\n${nodeRes.stdout}\n${nodeRes.stderr}`);
    assert.equal(
      normConfirm(rustRes.stdout.replace(/\r\n/g, "\n")),
      normConfirm(nodeRes.stdout.replace(/\r\n/g, "\n")),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Rust preview -> Rust CLI run --confirm forwards to Node dispatch once and refuses replay", () => {
  const bin = rustBinary();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-rust-confirm-e2e-")));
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
  // Agentless compute-only manifest executes end-to-end in Node without spawning any LLM CLI
  const manifest = join(repo, "compute.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      goal: "Compute handoff",
      tasks: [{ id: "ok", compute: "1 == 1" }],
    }),
  );
  try {
    const baseEnv = { ...process.env, SWARM_HOME: state, SWARM_IMPL_TRACE: "1" };
    const preview = spawnSync(
      bin,
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", state, "run", manifest],
      { cwd: repo, env: baseEnv, encoding: "utf8", windowsHide: true },
    );
    assert.equal(preview.status, 0, `preview failed:\n${preview.stdout}\n${preview.stderr}`);
    assert.match(preview.stderr, /swarm-impl: rust run:preview/);
    const m = preview.stdout.match(/--confirm ([0-9a-f]{12,})/);
    assert.ok(m, `missing confirm token:\n${preview.stdout}`);
    const token = m[1];

    // First --confirm via Rust launcher dispatches natively in Rust (Stage 4B)
    const first = spawnSync(
      bin,
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", state, "run", manifest, "--confirm", token],
      { cwd: repo, env: baseEnv, encoding: "utf8", windowsHide: true },
    );
    assert.equal(first.status, 0, `first confirm failed:\n${first.stdout}\n${first.stderr}`);
    assert.match(first.stderr, /swarm-impl: rust run:dispatch/);

    // Replay with the same token must be refused (exit 1) and reprint a fresh confirm line
    const replay = spawnSync(
      bin,
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", state, "run", manifest, "--confirm", token],
      { cwd: repo, env: baseEnv, encoding: "utf8", windowsHide: true },
    );
    assert.equal(replay.status, 1, `replay should fail:\n${replay.stdout}\n${replay.stderr}`);
    assert.match(replay.stdout, /confirm: swarm run .* --confirm [0-9a-f]{12,}/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
