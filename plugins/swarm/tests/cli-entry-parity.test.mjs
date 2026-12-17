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

    // P3: populated list with collision, unreadable, non-ASCII
    write(cwd, ".swarm/manifests/shared.json", JSON.stringify({ goal: "local goal" }));
    write(stateDir, "manifests/shared.json", JSON.stringify({ goal: "global goal" }));
    write(cwd, ".swarm/manifests/broken.json", "{broken");
    write(stateDir, "manifests/alpha.json", JSON.stringify({ goal: "first" }));
    assertSame("list-populated", ["list"], { cwd, stateDir });

    // P4, P5, P6, P8: forwarded commands
    assertSame("run-no-arg", ["run"], { cwd, stateDir });
    assertSame("status-missing", ["status", join(base, "nope")], { cwd, stateDir });
    assertSame("prune-no-arg", ["prune"], { cwd, stateDir });
    assertSame("statusline-no-sub", ["statusline"], { cwd, stateDir });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
