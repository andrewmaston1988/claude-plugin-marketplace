// Locate (or build once for `auto`) the compiled Rust `swarm` binary for tests.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RUST_MANIFEST = join(PLUGIN_ROOT, "rust", "Cargo.toml");
const BIN_NAME = process.platform === "win32" ? "swarm.exe" : "swarm";
const DEBUG_BIN = join(PLUGIN_ROOT, "rust", "target", "debug", BIN_NAME);

let cached = null;

export function rustBinary(override = process.env.SWARM_CLI_BIN) {
  if (override && override !== "auto") {
    if (!existsSync(override)) {
      throw new Error(`SWARM_CLI_BIN does not exist: ${override}`);
    }
    return override;
  }
  if (cached && existsSync(cached)) return cached;
  if (!existsSync(DEBUG_BIN)) {
    const r = spawnSync("cargo", ["build", "--manifest-path", RUST_MANIFEST], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (r.status !== 0) {
      throw new Error(`cargo build failed (${r.status}): ${r.stderr || r.stdout}`);
    }
  }
  cached = DEBUG_BIN;
  return cached;
}
