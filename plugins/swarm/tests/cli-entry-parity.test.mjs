// Direct A/B byte comparison between `node scripts/swarm.mjs` and the native Rust
// CLI entry (`swarm --plugin-root <root>`). `install` is intentionally excluded:
// the two entries write different shims by design (binary copy vs Node resolver).
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLI } from "./helpers/cli.mjs";
import { PLUGIN_ROOT, rustBinary } from "./helpers/rust-bin.mjs";

function write(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function runBoth(args, { cwd, stateDir }) {
  const env = {
    ...process.env,
    SWARM_HOME: stateDir,
    HOME: stateDir,
    USERPROFILE: stateDir,
    SWARM_REPAINT: "0",
    NO_COLOR: "1",
  };
  const js = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  const rust = spawnSync(rustBinary(), ["--plugin-root", PLUGIN_ROOT, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  return { js, rust };
}

function assertSame(label, args, ctx) {
  const { js, rust } = runBoth(args, ctx);
  assert.equal(rust.status, js.status, `${label}: exit code (rust=${rust.status} js=${js.status})`);
  assert.equal(rust.stdout, js.stdout, `${label}: stdout mismatch`);
  assert.equal(rust.stderr, js.stderr, `${label}: stderr mismatch`);
}

test("CLI entry A/B parity: usage, unknown commands, list, forwarded commands", () => {
  const base = mkdtempSync(join(tmpdir(), "swarm-cli-parity-"));
  const cwd = join(base, "cwd");
  const stateDir = join(base, "state");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  try {
    // P1: empty / unknown commands
    assertSame("empty", [], { cwd, stateDir });
    assertSame("--version", ["--version"], { cwd, stateDir });
    assertSame("frobnicate", ["frobnicate"], { cwd, stateDir });

    // P2: empty list
    assertSame("list-empty", ["list"], { cwd, stateDir });

    // P3: populated list with collision, unreadable, fenced JSON, non-JSON multibyte, and non-ASCII UTF-16 ordering
    write(cwd, ".swarm/manifests/shared.json", JSON.stringify({ goal: "local goal" }));
    write(stateDir, "manifests/shared.json", JSON.stringify({ goal: "global goal" }));
    write(cwd, ".swarm/manifests/broken.json", "{broken");
    write(cwd, ".swarm/manifests/café.txt", "ignored");
    write(stateDir, "manifests/alpha.json", "```json\n" + JSON.stringify({ goal: "first" }) + "\n```\n");
    write(stateDir, "manifests/\uE000-bmp.json", JSON.stringify({ goal: "bmp" }));
    write(stateDir, "manifests/\u{1F600}-astral.json", JSON.stringify({ goal: "astral" }));
    assertSame("list-populated", ["list"], { cwd, stateDir });

    // P4, P5, P6, P8: forwarded commands
    assertSame("run-no-arg", ["run"], { cwd, stateDir });
    assertSame("status-missing", ["status", join(base, "nope")], { cwd, stateDir });
    assertSame("prune-no-arg", ["prune"], { cwd, stateDir });
    assertSame("statusline-no-sub", ["statusline"], { cwd, stateDir });

    // Statusline render A/B byte equality (empty + active run under output/)
    const now = Date.now();
    const slEnv = { ...process.env, SWARM_HOME: stateDir, SWARM_STATUSLINE_NOW_MS: String(now) };
    const runSl = (mode, stdin) => spawnSync(
      mode === "rust" ? rustBinary() : process.execPath,
      mode === "rust"
        ? ["--plugin-root", PLUGIN_ROOT, "statusline", "render", "--state-dir", stateDir]
        : [CLI, "statusline", "render", "--state-dir", stateDir],
      { cwd, env: slEnv, input: stdin, encoding: "utf8", windowsHide: true },
    );
    const emptyJs = runSl("js", "{}");
    const emptyRs = runSl("rust", "{}");
    assert.equal(emptyRs.status, emptyJs.status);
    assert.equal(emptyRs.stdout, emptyJs.stdout);

    const tsIso = new Date(now - 60_000).toISOString();
    const rel = "output/C--code-proj/scenario-demo-1";
    write(stateDir, `${rel}/run.log`, [
      JSON.stringify({ event: "run-start", ts: tsIso, launcher: "s-1", tasks: [{ id: "a", model: "minimax-m3:cloud", provider: "ollama" }, { id: "b", model: "gpt-6-luna", provider: "codex" }] }),
      JSON.stringify({ id: "a", state: "ok", ts: tsIso, tokens: { input: 1000, output: 500, cacheCreation: 0, cacheRead: 4000 } }),
      JSON.stringify({ id: "b", state: "running", ts: tsIso, tokens: { input: 800, output: 200, cacheCreation: 0, cacheRead: 1000 } }),
    ].join("\n") + "\n");
    write(stateDir, `${rel}/heartbeat`, String(now));
    const liveJs = runSl("js", JSON.stringify({ session_id: "s-1" }));
    const liveRs = runSl("rust", JSON.stringify({ session_id: "s-1" }));
    assert.equal(liveRs.status, 0);
    assert.equal(liveRs.stdout, liveJs.stdout, "statusline render bytes must match JS verbatim");
    assert.match(liveRs.stdout, /demo.*1\/2.*gpt-6-luna.*2\.5k/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
