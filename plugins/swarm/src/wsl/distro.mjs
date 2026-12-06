// Talking to the distro from Windows: one bash runner, its quoting, and the token both sides share.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { swarmHome } from "../config.mjs";

/** A bash single-quoted word. */
export const shq = (text) => `'${String(text).replace(/'/g, "'\''")}'`;

/** The last line of a command's output, whatever its line endings. */
export const lastLine = (text) => text.trim().split(/\r?\n/).pop().trim();

/** Runs `script` in a bash login shell in `distro`. `stderr` carries the spawn error when wsl.exe could not run. */
export function runInDistro(distro, script, { timeout } = {}) {
  const r = spawnSync("wsl.exe", ["-d", distro, "--exec", "bash", "-lc", script], { encoding: "utf8", windowsHide: true, timeout });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
}

export const tokenPath = (home) => join(home, "wsl-token");

/** The service token, trimmed. A missing file throws, or gives null under `missingOk`. */
export function readToken(home = swarmHome(), { missingOk = false } = {}) {
  const file = tokenPath(home);
  try {
    return readFileSync(file, "utf8").trim();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    if (missingOk) return null;
    throw new Error(`swarm: no WSL token at ${file} — run swarm service install`);
  }
}
