// Imported first by every test file: points SWARM_HOME, HOME and USERPROFILE at a
// throwaway dir so a run cannot read or write the real ~/.swarm or ~/.claude.
// Child processes (node --test workers, CLI spawns) inherit it.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after } from "node:test";

export const swarmTempDir = (prefix) => mkdtempSync(join(tmpdir(), `swarm-${prefix}`));

export function fetchStateDir(pluginRoot, env = process.env) {
  const stateRoot = env.SWARM_HOME || join(env.HOME || env.USERPROFILE || tmpdir(), ".swarm");
  let norm = realpathSync.native(pluginRoot).replaceAll("\\", "/").replace(/\/+$/, "");
  if (process.platform === "win32") norm = norm.toLowerCase();
  const key = createHash("sha256").update(norm).digest("hex").slice(0, 12);
  return { stateRoot, key, dir: join(stateRoot, "fetch", key) };
}

export const heartbeatPath = (dir) => join(dir, ".heartbeat");
export function touchHeartbeat(dir, payload = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(heartbeatPath(dir), JSON.stringify({ at: Date.now(), pid: process.pid, ...payload }) + "\n");
}

// An inherited SWARM_HOME is only trustworthy when WE set it — the marker says so.
// Without it, an operator who exports SWARM_HOME in their shell gets their real
// store written to by the suite, which is the one thing this file exists to stop.
// Each test-file process mints its own home; the marker lets a CLI child a test
// spawns inherit that dir rather than minting a second.
if (!process.env.SWARM_HOME || process.env.SWARM_TEST_HOME !== "1") {
  const dir = swarmTempDir("test-home-");
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  // Every later os.tmpdir() here, and in a child that inherits this env, lands here.
  // A SIBLING of the home, never a child: the governance gate reads everything under
  // the home as swarm-owned, so a fixture inside it would pass checks it must fail.
  const tmpDir = swarmTempDir("tmp-");
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmpDir;
  // A test-owned config, never the operator's: theirs carries hooks that act on
  // their machine (one MSYS spawn per git command on Windows) and LFS filters.
  // A global FILE still loses to a repo-local core.hooksPath, which one test
  // installs as its subject. Fixed values; autocrlf matches the operator's so
  // content assertions see the same bytes.
  const gitconfig = join(dir, ".gitconfig");
  writeFileSync(gitconfig, [
    "[user]",
    "\tname = Swarm Test",
    "\temail = swarm-test@example.invalid",
    "[commit]",
    "\tgpgsign = false",
    "[core]",
    "\tautocrlf = false",
    "",
  ].join("\n"));
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.SWARM_HOME = dir;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.SWARM_TEST_HOME = "1";
  process.env.SWARM_CREDENTIALS = join(dir, "claude-credentials.json");
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH || ""}`;
  // Keep tests off the live vendor CLIs with PATH-first stubs. A real `agy models` or
  // `codex` run under this home writes its state there (a sqlite WAL, an updater lock,
  // crash logs) and its handles outlast the test, so the home's rmSync fails with EPERM.
  // Bare win32 spawn resolves only .exe/.com, so hostname.exe (40 KB) rejects their
  // arguments and exits 1. A node copy would cost ~90 MB per home. Cursor and agy's
  // fallback both resolve from LOCALAPPDATA, so that points at an empty dir.
  if (process.platform === "win32") {
    const systemBinary = join(process.env.SystemRoot || "C:\\Windows", "System32", "hostname.exe");
    if (!existsSync(systemBinary)) {
      throw new Error(`test vendor-CLI stub source missing: ${systemBinary}`);
    }
    for (const name of ["codex", "agy"]) copyFileSync(systemBinary, join(binDir, `${name}.exe`));
    process.env.LOCALAPPDATA = join(dir, "localappdata");
  } else {
    for (const name of ["codex", "agy"]) writeFileSync(join(binDir, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  // Only the process that minted them removes them; a worker would pull a dir out
  // from under its siblings.
  process.on("exit", () => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort on exit */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort on exit */ }
  });
}

// `hostId()` reads this, and an engine on a `wsl:` host treats a host-less lock as foreign, so
// the suite would judge locks differently inside WSL than on CI. Tests that need a WSL host
// inject `_hostId`.
delete process.env.WSL_DISTRO_NAME;

// No fetch in this process reaches a vendor. A CLI child a test spawns is not covered:
// it inherits the env, not this patch. An outbound TLS connect here has killed node
// outright with no output, so the run reports a bare `test failed` with nothing
// pointing at the request that caused it.
//
// Loopback stays open: several tests fetch the server they just started.
const realFetch = globalThis.fetch;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const blocked = [];
globalThis.fetch = (input, init) => {
  let url;
  try {
    // `new URL` is the resolution: a non-absolute input throws here and is handed
    // on, so the caller still sees fetch's own "Failed to parse URL" rejection.
    url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input?.url);
  } catch {
    return realFetch(input, init);
  }
  if (LOOPBACK.has(url.hostname)) return realFetch(input, init);
  blocked.push(url.href);
  return Promise.reject(new Error(`network access in a swarm test: ${url.href}`));
};

// A hook, not an exit code: the thrown error lands in the test report naming the
// URLs it refused, where a non-zero exit is reported as a bare `test failed`.
after(() => {
  if (blocked.length) throw new Error(`network access in a swarm test: ${blocked.join(", ")}`);
});
