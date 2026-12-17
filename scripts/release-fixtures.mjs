// Shared fixtures for the release publisher and verifier suites: temporary trees, a real
// bare origin, and the async spawn both CLIs need. One copy, so a fixture rule (the bare
// origin's own hooks above all) cannot hold in one suite and not the other.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export { EXPECTED_ASSETS as ASSETS } from "./release-contract.mjs";

export const MARKETPLACE =
  `${JSON.stringify({ name: "fixture", plugins: [{ name: "swarm", source: "./plugins/swarm" }] }, null, 2)}\n`;

export function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

export function write(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

// Spawn asynchronously: a fixture's HTTP server lives in the test process, so a
// blocking spawnSync would deadlock the CLI waiting for its response.
export function runNode(script, args, cwd = ROOT, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

export function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// The fixtures' bare origin must run its own hooks: an ambient `core.hooksPath` (set
// globally on some hosts) replaces repo-local hook lookup, so a blocking hook a fixture
// installs would never run and the push it must reject would succeed.
export function makeRepo(t, prefix) {
  const root = tmpDir(t, prefix);
  const origin = join(root, "origin.git");
  git(root, "init", "--bare", "-q", origin);
  git(origin, "config", "core.hooksPath", join(origin, "hooks"));
  const seed = join(root, "seed");
  git(root, "init", "-q", seed);
  git(seed, "checkout", "-q", "-b", "master");
  git(seed, "config", "user.email", "release@example.com");
  git(seed, "config", "user.name", "release");
  git(seed, "config", "commit.gpgsign", "false");
  git(seed, "config", "core.autocrlf", "false");
  git(seed, "remote", "add", "origin", origin);
  return { root, origin, seed };
}

export const push = (seed, ...refs) => git(seed, "push", "-q", "origin", ...refs);
