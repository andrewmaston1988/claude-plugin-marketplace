// Forwarder for `scripts/swarm.mjs serve`: delegates directly to the native Rust
// binary (`bin/swarm[.exe]`, `SWARM_CLI_BIN`, or `rust/target/debug/swarm[.exe]`).
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXE = process.platform === "win32" ? "swarm.exe" : "swarm";

function findRustBinary() {
  if (process.env.SWARM_CLI_BIN && existsSync(process.env.SWARM_CLI_BIN)) {
    return process.env.SWARM_CLI_BIN;
  }
  for (const rel of [`rust/target/debug/${EXE}`, `rust/target/release/${EXE}`, `bin/${EXE}`]) {
    const p = fileURLToPath(new URL(`../${rel}`, import.meta.url));
    if (existsSync(p)) return p;
  }
  return null;
}

export async function cmdServe(rest = []) {
  const bin = findRustBinary();
  if (!bin) {
    process.stderr.write(
      "swarm serve requires the native Rust binary — run `swarm install` or fetch the release binary first.\n",
    );
    return 1;
  }
  const r = spawnSync(bin, ["--plugin-root", PLUGIN_ROOT, "serve", ...rest], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: process.env,
    windowsHide: true,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  return r.status ?? 1;
}
