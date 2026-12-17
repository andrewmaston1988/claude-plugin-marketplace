// The Windows fetch-to-launch proof: the production fetch-binary.cmd publishes the pinned
// asset's exact bytes, and the registered swarm-hook.cmd then executes that file.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchStateDir } from "../src/config-home.mjs";
import { swarmTempDir } from "../src/temp-dir.mjs";

const winOnly = { skip: process.platform !== "win32" && "needs cmd.exe" };
const BIN = fileURLToPath(new URL("../bin/", import.meta.url));
const ASSET = "swarm-windows-x64.exe";
const TAG = "v1.2.3";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function spawnAsync(command, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    const timer = opts.timeout ? setTimeout(() => { child.kill(); reject(new Error(`timed out after ${opts.timeout}ms`)); }, opts.timeout) : null;
    child.on("error", (error) => { if (timer) clearTimeout(timer); reject(error); });
    child.on("close", (status) => {
      if (timer) clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function install(t, suffix = "") {
  // `.native` expands an 8.3 TEMP component (CI's RUNNER~1); the plain JS realpath keeps it.
  const cwd = realpathSync.native(swarmTempDir("fetch-win-launch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, `plugin root${suffix}`);
  const state = join(cwd, `state root${suffix}`);
  mkdirSync(join(root, "bin"), { recursive: true });
  // The production entry points, byte for byte (the .cmd files are CRLF in the repository).
  for (const name of ["fetch-binary.cmd", "fetch-binary.ps1", "fetch-lib.ps1", "fetch-limits.sh", "swarm-hook.cmd"]) {
    copyFileSync(join(BIN, name), join(root, "bin", name));
  }
  writeFileSync(join(root, "bin", "release.json"), `{"tag":"${TAG}"}`);
  return { cwd, root, state, fetchDir: join(state, "fetch", "fixture") };
}

// The fixture release redirects both requests to a payload URL, so the production curl
// invocation must follow the release host's redirect before it can verify anything.
async function serveRelease(t, payload, sums) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url.startsWith("/payload/")) {
      const name = decodeURIComponent(req.url.split("/").pop());
      res.writeHead(200);
      res.end(name === "SHA256SUMS" ? sums : payload);
      return;
    }
    res.writeHead(302, { location: `/payload/${encodeURIComponent(req.url.split("/").pop())}` });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}/releases/download`, requests };
}

test("the Windows wrapper publishes the pinned asset and the registered hook executes it", winOnly, async (t) => {
  const { cwd, root, state, fetchDir } = install(t);
  // A real executable is the payload, so the published swarm.exe can be launched; its bytes
  // are still compared against what the release served.
  const payload = readFileSync(process.execPath);
  const { base, requests } = await serveRelease(t, payload, `${sha256(payload)}  ${ASSET}\n`);
  const primary = join(root, "bin", "swarm.exe");
  const shell = process.env.ComSpec || "cmd.exe";

  const paths = [fetchDir, state, join(root, "bin", "release.json"), primary, join(state, "bin", "fixture", "swarm.exe")];
  const command = `"${join(root, "bin", "fetch-binary.cmd")}" ${paths.map((path) => `"${path}"`).join(" ")}`;
  const fetch = await spawnAsync(shell, ["/d", "/s", "/c", `"${command}"`], {
    windowsVerbatimArguments: true,
    env: { ...process.env, SWARM_RELEASE_PREFIX: base },
    cwd,
    timeout: 120000,
  });
  equal(fetch.status, 0, fetch.stderr || fetch.stdout);
  ok(existsSync(primary), "the wrapper published bin\\swarm.exe");
  equal(sha256(readFileSync(primary)), sha256(payload), "the published bytes are the release asset's exact bytes");
  equal(requests.filter((url) => url.startsWith("/payload/")).length, 2, "both requests followed the redirect");
  deepEqual(readdirSync(join(root, "bin")).filter((name) => name.startsWith("swarm.exe.part-")), [], "nothing is left staged");

  // The copied executable runs the extensionless hook fixture from the caller's cwd.
  writeFileSync(join(cwd, "hook"), `
    const fs = require("node:fs");
    console.log(JSON.stringify({
      executable: process.execPath,
      argv: process.argv.slice(2),
      input: fs.readFileSync(0, "utf8"),
    }));
    process.exitCode = 3;
  `);
  const args = ["PreToolUse", "deny", "claude", "hooks/fixture.mjs"];
  const hookCommand = `"${join(root, "bin", "swarm-hook.cmd")}" ${args.map((arg) => `"${arg}"`).join(" ")}`;
  const hook = spawnSync(shell, ["/d", "/s", "/c", `"${hookCommand}"`], {
    windowsVerbatimArguments: true,
    env: { ...process.env, SWARM_LEAF: "0" },
    input: "hook payload\n",
    cwd,
    encoding: "utf8",
    timeout: 60000,
  });
  equal(hook.status, 3, hook.stderr || hook.error?.message);
  const result = JSON.parse(hook.stdout);
  equal(result.executable.toLowerCase(), primary.toLowerCase(), "the registered hook executed the fetched launcher");
  equal(result.input, "hook payload\n");
});

test("swarm-hook.cmd spawns the fetcher when the launcher is missing and then executes it", winOnly, async (t) => {
  const { cwd, root, state } = install(t);
  const payload = readFileSync(process.execPath);
  const { base, requests } = await serveRelease(t, payload, `${sha256(payload)}  ${ASSET}\n`);
  const primary = join(root, "bin", "swarm.exe");
  const shell = process.env.ComSpec || "cmd.exe";
  writeFileSync(join(cwd, "hook"), `
    const fs = require("node:fs");
    console.log(JSON.stringify({ executable: process.execPath, argv: process.argv.slice(2), input: fs.readFileSync(0, "utf8") }));
    process.exitCode = 7;
  `);
  const hookCommand = `"${join(root, "bin", "swarm-hook.cmd")}" "PreToolUse" "deny" "claude" "hooks/fixture.mjs"`;
  const env = { ...process.env, SWARM_HOME: state, SWARM_LEAF: "0", SWARM_RELEASE_PREFIX: base };

  const cold = await spawnAsync(shell, ["/d", "/s", "/c", `"${hookCommand}"`], {
    windowsVerbatimArguments: true, env, cwd, input: "cold\n", timeout: 60000,
  });
  equal(cold.status, 0, cold.stderr || cold.stdout);

  const deadline = Date.now() + 60000;
  while (!existsSync(primary) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  ok(existsSync(primary), "swarm-hook.cmd's detached fetcher published bin\\swarm.exe");
  equal(sha256(readFileSync(primary)), sha256(payload), "wrapper-fetched bytes match the release");
  ok(requests.filter((url) => url.startsWith("/payload/")).length >= 2, "wrapper fetch followed redirects");

  const warm = await spawnAsync(shell, ["/d", "/s", "/c", `"${hookCommand}"`], {
    windowsVerbatimArguments: true, env, cwd, input: "warm\n", timeout: 60000,
  });
  equal(warm.status, 7, warm.stderr || warm.stdout);
  const parsed = JSON.parse(warm.stdout);
  equal(parsed.executable.toLowerCase(), primary.toLowerCase(), "subsequent hook call executes the wrapper-fetched launcher");
  equal(parsed.input, "warm\n");
});

test("swarm-hook.cmd preserves non-ASCII paths for both primary and fallback launchers", winOnly, (t) => {
  const { cwd, root, state } = install(t, " — café 日本語");
  const { key } = fetchStateDir(root, { SWARM_HOME: state });
  const fallback = join(state, "bin", key, "swarm.exe");
  const primary = join(root, "bin", "swarm.exe");
  mkdirSync(join(state, "bin", key), { recursive: true });
  writeFileSync(join(cwd, "hook"), `
    const fs = require("node:fs");
    console.log(JSON.stringify({ executable: process.execPath, argv: process.argv.slice(2), input: fs.readFileSync(0, "utf8") }));
    process.exitCode = 5;
  `);
  const shell = process.env.ComSpec || "cmd.exe";
  const hookCommand = `"${join(root, "bin", "swarm-hook.cmd")}" "PreToolUse" "deny" "claude" "hooks/fixture.mjs" "arg with space"`;
  for (const [label, target] of [["fallback", fallback], ["primary", primary]]) {
    copyFileSync(process.execPath, target);
    const hook = spawnSync(shell, ["/d", "/s", "/c", `"${hookCommand}"`], {
      windowsVerbatimArguments: true,
      env: { ...process.env, SWARM_HOME: state, SWARM_LEAF: "0" },
      input: `${label} payload\n`,
      cwd,
      encoding: "utf8",
      timeout: 60000,
    });
    equal(hook.status, 5, `${label}: ${hook.stderr || hook.error?.message}`);
    const parsed = JSON.parse(hook.stdout);
    equal(parsed.executable.toLowerCase(), target.toLowerCase(), `${label} launcher path preserved`);
    equal(parsed.input, `${label} payload\n`);
    ok(parsed.argv.includes("arg with space"), `${label} trailing arg preserved`);
  }
});
