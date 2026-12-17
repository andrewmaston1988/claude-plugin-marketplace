// Parity harness for comparing Node hook scripts (`node hooks/<target>`) against the
// native Rust launcher (`swarm hook --event ... --host ... --on-missing-node ...`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RUST_MANIFEST = join(PLUGIN_ROOT, "rust", "Cargo.toml");
const BIN_NAME = process.platform === "win32" ? "swarm.exe" : "swarm";
const DEBUG_BIN = join(PLUGIN_ROOT, "rust", "target", "debug", BIN_NAME);

let built = false;

export function rustBinary() {
  if (!built && !existsSync(DEBUG_BIN)) {
    const r = spawnSync("cargo", ["build", "--manifest-path", RUST_MANIFEST], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (r.status !== 0) {
      throw new Error(`cargo build failed (${r.status}): ${r.stderr || r.stdout}`);
    }
  }
  built = true;
  return DEBUG_BIN;
}

export function nodeFreePath() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-no-node-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function makeGitOnlyPath() {
  const dir = realTempDir("swarm-git-only-");
  const lookup = spawnSync(process.platform === "win32" ? "where" : "which", ["git"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const gitBin = (lookup.stdout || "").trim().split(/\r?\n/)[0]?.trim();
  if (gitBin && existsSync(gitBin)) {
    if (process.platform === "win32") {
      const gitDir = dirname(gitBin);
      if (!existsSync(join(gitDir, "node.exe"))) {
        return { dir: gitDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
      }
    } else {
      symlinkSync(gitBin, join(dir, "git"));
    }
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function snapshotState(dir) {
  const out = {};
  if (!existsSync(dir)) return out;
  const walk = (cur, rel) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === ".locks") continue;
        walk(full, key);
      } else {
        out[key] = maskTimestamps(readFileSync(full, "utf8"));
      }
    }
  };
  walk(dir, "");
  return out;
}

function maskTimestamps(text) {
  // Mask raw epoch ms stamps in skill-ack / nudge-seen files so Node vs Rust compare equal.
  if (/^\d{13}$/.test(text.trim())) return "<EPOCH_MS>";
  return text.replace(/"t":\d{13}/g, '"t":<EPOCH_MS>');
}

export function runEntry(mode, {
  target,
  event = "PreToolUse",
  host = "claude",
  posture = "allow",
  args = [],
  stdin = "",
  env = {},
  stateDir,
  cwd = PLUGIN_ROOT,
  noNode = false,
}) {
  const baseEnv = { ...process.env };
  delete baseEnv.SWARM_LEAF;
  delete baseEnv.SWARM_LEAF_GUARD;
  delete baseEnv.SWARM_WRITE_GUARD_ROOTS;
  delete baseEnv.CORRELATION_ID;
  delete baseEnv.CLAUDE_CODE_ENTRYPOINT;
  const runEnv = { ...baseEnv, SWARM_HOME: stateDir, ...env };
  let noNodeDir = null;
  if (noNode) {
    noNodeDir = nodeFreePath();
    runEnv.PATH = noNodeDir.dir;
  }
  try {
    if (mode === "node") {
      const script = join(PLUGIN_ROOT, target);
      const r = spawnSync(process.execPath, [script, ...args], {
        input: stdin,
        encoding: "utf8",
        env: runEnv,
        cwd,
        windowsHide: true,
      });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    }
    const bin = rustBinary();
    const r = spawnSync(
      bin,
      [
        "hook",
        "--event", event,
        "--host", host,
        "--on-missing-node", posture,
        "--plugin-root", PLUGIN_ROOT,
        "--state-dir", stateDir,
        target,
        ...args,
      ],
      { input: stdin, encoding: "utf8", env: runEnv, cwd, windowsHide: true },
    );
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  } finally {
    noNodeDir?.cleanup();
  }
}

function maskStateDir(text, stateDir) {
  const fwd = stateDir.replace(/\\/g, "/");
  const jsonEsc = JSON.stringify(stateDir).slice(1, -1);
  return text
    .split(jsonEsc).join("<STATE>")
    .split(stateDir).join("<STATE>")
    .split(fwd).join("<STATE>");
}

function normState(state, stateDir) {
  const out = {};
  for (const [k, v] of Object.entries(state)) out[k] = maskStateDir(v, stateDir);
  return out;
}

export function realTempDir(prefix) {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

export function runBoth(spec, setupState = null) {
  const nodeState = realTempDir("swarm-parity-node-");
  const rustState = realTempDir("swarm-parity-rust-");
  try {
    setupState?.(nodeState);
    setupState?.(rustState);
    const nodeRes = runEntry("node", { ...spec, stateDir: nodeState });
    const rustRes = runEntry("rust", { ...spec, stateDir: rustState });
    return {
      node: {
        ...nodeRes,
        stdout: maskStateDir(nodeRes.stdout, nodeState),
        state: normState(snapshotState(nodeState), nodeState),
      },
      rust: {
        ...rustRes,
        stdout: maskStateDir(rustRes.stdout, rustState),
        state: normState(snapshotState(rustState), rustState),
      },
    };
  } finally {
    rmSync(nodeState, { recursive: true, force: true });
    rmSync(rustState, { recursive: true, force: true });
  }
}

export function assertParity(name, spec, setup = null) {
  const { node, rust } = runBoth(spec, setup);
  assert.equal(rust.status, node.status, `${name}: exit code mismatch (rust=${rust.status} node=${node.status})`);
  assert.equal(rust.stdout, node.stdout, `${name}: stdout mismatch`);
  assert.deepEqual(rust.state, node.state, `${name}: state mismatch`);
  return { node, rust };
}

export function writeFile(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}
