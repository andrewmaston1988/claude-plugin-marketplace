// Fetcher fixtures the plan requires and the earlier wrapper suite did not carry:
// the read-only install path, tag binding across two releases, a real redirect hop,
// and stale-part ownership while a live download holds the lock.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_PENDING, MARKER, PENDING_MARKER, shellWords } from "../src/wsl/plugin-copy.mjs";
import {
  FETCH_DEADLINE_S, FETCH_LIMITS_ERROR, FETCH_LOCK_GRACE_S, FETCH_LOCK_INIT_S,
  lockHasLiveOwner, parseFetchLimits,
} from "../src/wsl/plugin-copy-lock.mjs";
import { swarmTempDir } from "../src/temp-dir.mjs";

const bin = fileURLToPath(new URL("../bin/", import.meta.url));
const posixOnly = { skip: process.platform === "win32" && "needs a POSIX sh" };
const rootOnly = { skip: process.platform === "win32" ? "needs a POSIX sh" : (process.getuid?.() === 0 ? "chmod cannot deny root" : false) };
const ASSET = "swarm-linux-x64";
const RELEASE_PREFIX = "https://github.com/andrewmaston1988/claude-plugin-marketplace/releases/download";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (path, body, mode = 0o644) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body, { mode }); };
async function waitFor(check, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(50); }
  throw new Error("timed out waiting for the fixture");
}

function fetchTree(t) {
  const tmp = realpathSync(swarmTempDir("fetch-release-")), root = join(tmp, "plugin root"), state = join(tmp, "state root");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const name of ["swarm-hook.sh", "swarm-hook.cmd"]) {
    write(join(root, "bin", name), readFileSync(join(bin, name), "utf8"), 0o755);
  }
  for (const name of ["fetch-binary.sh", "fetch-lib.sh"]) write(join(root, "bin", name), readFileSync(join(bin, name), "utf8"), 0o755);
  write(join(root, "bin", "fetch-limits.sh"), readFileSync(join(bin, "fetch-limits.sh"), "utf8"), 0o644);
  write(join(root, "hooks", "fixture.mjs"), 'console.log("legacy target ran");\n');
  write(join(root, "bin", "release.json"), '{"tag":"v1.2.3"}');
  const key = createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 12), fetchDir = join(state, "fetch", key);
  const env = { ...process.env, SWARM_HOME: "../state root", SWARM_LEAF: "0" };
  const paths = [fetchDir, state, join(root, "bin", "release.json"), join(root, "bin", "swarm"), join(state, "bin", key, "swarm")];
  const argv = (entry, args) => entry.endsWith(".cmd") ? ["/bin/sh", [join(root, "bin", entry), ...args]] : [join(root, "bin", entry), args];
  const options = (extra) => ({ cwd: tmp, env: { ...env, ...extra }, input: "hook payload\n", encoding: "utf8", timeout: 30000 });
  const run = (entry, args, extra = {}) => spawnSync(...argv(entry, args), options(extra));
  const fetcher = (extra = {}) => spawnSync(join(root, "bin", "fetch-binary.sh"), paths, { ...options(extra), timeout: 60000 });
  return { tmp, root, state, key, fetchDir, env, paths, run, fetcher };
}

// `date`/`uname` are pinned for determinism; the fake curl records argv and serves the
// fixture release. A per-tag directory (`<dir>/<tag>/<asset>`) lets a fixture publish
// two releases with the same asset names.
function makeShims(tree) {
  const dir = join(tree.tmp, "shims");
  write(join(dir, "date"), `#!/bin/sh\nf="\${SWARM_EPOCH_FILE:-}"\nif [ -n "$f" ] && [ -s "$f" ]; then\n  sed -n '1p' "$f"\n  if [ "$(wc -l < "$f")" -gt 1 ]; then sed '1d' "$f" > "$f.next" && mv "$f.next" "$f"; fi\nelse\n  /bin/date +%s\nfi\n`, 0o755);
  write(join(dir, "uname"), '#!/bin/sh\ncase "${1:-}" in -m) printf "%s\\n" "${SWARM_FAKE_ARCH:-x86_64}" ;; *) printf "%s\\n" "${SWARM_FAKE_PLATFORM:-Linux}" ;; esac\n', 0o755);
  write(join(dir, "curl"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2), url = args[args.length - 1];
if (!url.startsWith(${JSON.stringify(RELEASE_PREFIX)} + "/")) { console.error("unexpected url " + url); process.exit(2); }
if (process.env.SWARM_CURL_LOG) fs.appendFileSync(process.env.SWARM_CURL_LOG, JSON.stringify(args) + "\\n");
const name = url.endsWith("/SHA256SUMS") ? "SHA256SUMS" : url.split("/").pop();
const parts = url.split("/"), tag = parts[parts.length - 2];
const base = process.env.SWARM_FIXTURE_DIR;
const tagged = base + "/" + tag + "/" + name;
const source = fs.existsSync(tagged) ? tagged : base + "/" + name;
const max = Number(args[args.indexOf("--max-time") + 1] || "0");
const delay = Number(process.env[name === "SHA256SUMS" ? "SWARM_SUMS_DELAY_MS" : "SWARM_ASSET_DELAY_MS"] || "0");
const wait = max > 0 ? Math.min(delay, max * 1000) : delay;
if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
if (max > 0 && delay > max * 1000) { console.error("curl: (28) timed out"); process.exit(28); }
if (!fs.existsSync(source)) { console.error("curl: (22) 404"); process.exit(22); }
fs.copyFileSync(source, args[args.indexOf("--output") + 1]);
`, 0o755);
  return dir;
}
const shimEnv = (tree, extra = {}) => ({ PATH: `${makeShims(tree)}${delimiter}${process.env.PATH}`, ...extra });
const releaseFiles = (tree) => {
  const dir = join(tree.tmp, "release");
  const body = '#!/bin/sh\necho "fetched $*"\nexit 7\n';
  write(join(dir, ASSET), body, 0o755);
  write(join(dir, "SHA256SUMS"), `${sha256(body)}  ${ASSET}\n`);
  return dir;
};

function findOnPath(name) {
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* keep looking */ }
  }
  return "";
}

const curlArgs = (path) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("a read-only plugin bin stages, verifies and publishes in the state-root fallback", rootOnly, async (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree), pluginBin = join(tree.root, "bin");
  chmodSync(pluginBin, 0o555);
  try {
    // A non-English locale must not change the fallback decision.
    const env = shimEnv(tree, { SWARM_FIXTURE_DIR: release, LC_ALL: "fr_FR.UTF-8", LANG: "fr_FR.UTF-8" });
    const result = tree.fetcher(env);
    equal(result.status, 0, result.stderr);
    const fallback = join(tree.state, "bin", tree.key, "swarm");
    await waitFor(() => existsSync(fallback));
    equal(statSync(fallback).mode & 0o111, 0o111, "the fallback launcher is executable");
    equal(existsSync(join(pluginBin, "swarm")), false, "nothing is published beside a read-only primary");
    deepEqual(readdirSync(pluginBin).filter((name) => name.includes(".part-")), [], "nothing is staged under the read-only primary");
    const log = readFileSync(join(tree.fetchDir, "fetch.log"), "utf8");
    ok(log.includes("staging-fallback"), "the log records the permission failure that chose the fallback");
    ok(/permission denied|access .*denied|access is denied/i.test(log), log);
    const hook = tree.run("swarm-hook.sh", ["Stop", "allow", "claude", "hooks/fixture.mjs"], env);
    equal(hook.status, 7, hook.stderr || "the wrapper execs the fallback launcher");
  } finally {
    chmodSync(pluginBin, 0o755);
  }
});

test("the fetcher installs the pinned tag's bytes, never a newer release's", posixOnly, async (t) => {
  const tree = fetchTree(t), release = join(tree.tmp, "release"), curlLog = join(tree.tmp, "curl.log");
  const pinned = '#!/bin/sh\nexit 11\n', newer = '#!/bin/sh\nexit 12\n';
  write(join(release, "v1.2.3", ASSET), pinned, 0o755);
  write(join(release, "v1.2.3", "SHA256SUMS"), `${sha256(pinned)}  ${ASSET}\n`);
  write(join(release, "v9.9.9", ASSET), newer, 0o755);
  write(join(release, "v9.9.9", "SHA256SUMS"), `${sha256(newer)}  ${ASSET}\n`);
  writeFileSync(curlLog, "");
  const result = tree.fetcher(shimEnv(tree, { SWARM_FIXTURE_DIR: release, SWARM_CURL_LOG: curlLog }));
  equal(result.status, 0, result.stderr);
  const target = join(tree.root, "bin", "swarm");
  await waitFor(() => existsSync(target));
  equal(readFileSync(target, "utf8"), pinned, "the pinned tag's bytes are the ones installed");
  const urls = curlArgs(curlLog).map((call) => call.at(-1));
  equal(urls.length, 2, "one asset and one SHA256SUMS request");
  ok(urls.every((url) => url.startsWith(`${RELEASE_PREFIX}/v1.2.3/`)), urls.join(","));
  ok(!urls.some((url) => url.includes("v9.9.9") || url.includes("/latest")), urls.join(","));
});

// ---- real curl against a redirecting server ---------------------------------
function serveRedirects(t, payload, sums) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const name = decodeURIComponent(req.url.split("/").pop());
    if (req.url.startsWith("/payload/")) {
      const body = name === "SHA256SUMS" ? sums : payload;
      res.writeHead(200);
      return res.end(body);
    }
    // A 302 with no body: a fetcher that ignores redirects saves nothing to verify.
    res.writeHead(302, { location: `/payload/${encodeURIComponent(name)}` });
    return res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    t.after(() => { server.closeAllConnections?.(); server.close(); });
    resolve({ base: `http://127.0.0.1:${server.address().port}/releases/download`, requests });
  }));
}

function runFetcherAsync(tree, env) {
  return new Promise((resolve) => {
    const child = spawn(join(tree.root, "bin", "fetch-binary.sh"), tree.paths, { cwd: tree.tmp, env: { ...process.env, ...env } });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

test("the real curl follows the release's redirect for both requests", posixOnly, async (t) => {
  const tree = fetchTree(t), payload = '#!/bin/sh\nexit 21\n';
  const { base, requests } = await serveRedirects(t, payload, `${sha256(payload)}  ${ASSET}\n`);
  const result = await runFetcherAsync(tree, { SWARM_RELEASE_PREFIX: base });
  equal(result.status, 0, result.stderr);
  const target = join(tree.root, "bin", "swarm");
  await waitFor(() => existsSync(target));
  equal(readFileSync(target, "utf8"), payload, "the redirected payload was verified and published");
  ok(requests.some((url) => url.startsWith("/payload/")), `no redirect was followed: ${requests.join(", ")}`);
  equal(statSync(target).mode & 0o111, 0o111);
});

test("real curl publishes nothing when the release answers 404 or 500", posixOnly, async (t) => {
  for (const status of [404, 500]) {
    const tree = fetchTree(t);
    const server = createServer((req, res) => { res.writeHead(status); res.end("error"); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections?.(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}/releases/download`;
    const result = await runFetcherAsync(tree, { SWARM_RELEASE_PREFIX: base });
    ok(result.status !== 0, `HTTP ${status} must fail the fetch`);
    equal(existsSync(join(tree.root, "bin", "swarm")), false, `HTTP ${status} publishes nothing`);
    ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes("failed"), "the failure is recorded");
  }
});

test("a losing caller never sweeps the live owner's staged part", posixOnly, async (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree), env = shimEnv(tree, { SWARM_FIXTURE_DIR: release, SWARM_ASSET_DELAY_MS: "5000" });
  const parts = () => readdirSync(join(tree.root, "bin")).filter((name) => name.includes(".part-"));
  const first = spawn(join(tree.root, "bin", "fetch-binary.sh"), tree.paths, { cwd: tree.tmp, env: { ...process.env, ...env }, stdio: "ignore" });
  t.after(() => { if (first.exitCode === null) first.kill("SIGKILL"); });
  await waitFor(() => existsSync(join(tree.fetchDir, "lock", "pid")));
  await waitFor(() => parts().length === 1);
  const staged = join(tree.root, "bin", parts()[0]);

  const loser = tree.fetcher({ ...env, SWARM_ASSET_DELAY_MS: "0" });
  equal(loser.status, 0, loser.stderr);
  ok(existsSync(staged), "the losing caller leaves the live owner's staged file intact");

  await waitFor(() => existsSync(join(tree.root, "bin", "swarm")), 30000);
  equal(existsSync(staged), false, "the owner verified and renamed its staged file");

  // The publish rename precedes the owner's finalize, so a fetcher started as soon as
  // `swarm` appears may still find the lock held: it correctly reports lock-busy and
  // sweeps nothing. The control needs a dead owner, so wait for this one to exit and
  // release its lock before counting on the next fetcher to acquire it.
  await waitFor(() => first.exitCode !== null && !existsSync(join(tree.fetchDir, "lock")), 30000);

  // Control: a part left by a dead owner is swept only by the fetcher that owns the lock.
  const stale = join(tree.root, "bin", "swarm.part-dead");
  write(stale, "stale", 0o644);
  equal(tree.fetcher(shimEnv(tree, { SWARM_FIXTURE_DIR: release })).status, 0);
  await waitFor(() => !existsSync(stale));
});

test("an unreadable start time falls back to the attempt age, not a recycled-pid reclaim", posixOnly, async (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree);
  // A ps that exists but cannot report lstart: the owner is live, the instance is uncheckable.
  const nops = join(tree.tmp, "ps-nops");
  write(join(nops, "ps"), "#!/bin/sh\nexit 0\n", 0o755);
  const base = shimEnv(tree, { SWARM_FIXTURE_DIR: release });
  const env = { ...base, PATH: `${nops}${delimiter}${base.PATH}` };
  const owner = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => owner.kill("SIGKILL"));
  const record = join(tree.fetchDir, "lock", "pid");
  const writeRecord = (attempt) => write(record, JSON.stringify({ pid: owner.pid, startTime: "unreadable", attempt }));

  writeRecord(Math.floor(Date.now() / 1000));
  const live = tree.fetcher(env);
  equal(live.status, 0, live.stderr);
  ok(existsSync(record), "a live owner whose start time cannot be read keeps its lock");
  equal(existsSync(join(tree.root, "bin", "swarm")), false, "no download inside the deadline");
  ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes('"outcome":"lock-busy"'), "the caller waits");

  // Past the deadline the same unreadable instance is a dead attempt to retry.
  writeRecord(Math.floor(Date.now() / 1000) - 400);
  const retried = tree.fetcher(env);
  equal(retried.status, 0, retried.stderr);
  await waitFor(() => existsSync(join(tree.root, "bin", "swarm")));
});

test("a fetcher that no longer owns the lock leaves the successor's lock alone", posixOnly, async (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree);
  const env = shimEnv(tree, { SWARM_FIXTURE_DIR: release, SWARM_ASSET_DELAY_MS: "1500" });
  const child = spawn(join(tree.root, "bin", "fetch-binary.sh"), tree.paths, { cwd: tree.tmp, env: { ...process.env, ...env }, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const record = join(tree.fetchDir, "lock", "pid");
  await waitFor(() => existsSync(record));

  // A successor reclaimed the lock while this attempt was downloading.
  const successor = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => successor.kill("SIGKILL"));
  const started = spawnSync("ps", ["-o", "lstart=", "-p", String(successor.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout.trim().replace(/\s+/g, " ");
  write(record, JSON.stringify({ pid: successor.pid, startTime: started, attempt: Math.floor(Date.now() / 1000) }));

  const closed = once(child, "close");
  child.kill();
  await closed;
  ok(existsSync(record), "the old owner must not delete a lock it no longer owns");
  equal(JSON.parse(readFileSync(record, "utf8")).pid, successor.pid);
});

test("the lock owner trims fetch.log to a bounded tail", posixOnly, async (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree), log = join(tree.fetchDir, "fetch.log");
  mkdirSync(tree.fetchDir, { recursive: true });
  writeFileSync(log, Array.from({ length: 400 }, (_, i) => `old ${i}`).join("\n") + "\n");
  const result = tree.fetcher(shimEnv(tree, { SWARM_FIXTURE_DIR: release }));
  equal(result.status, 0, result.stderr);
  const lines = readFileSync(log, "utf8").trim().split("\n");
  ok(lines.length <= 201, `the log kept ${lines.length} lines`);
  ok(lines.at(-1).includes('"outcome":"published"'), "this attempt is appended after the trim");
  ok(!lines.some((line) => line.includes("old 0")), "the oldest lines are dropped");
});

test("an unchanged manifest-error record costs one parser pass, not five pipelines", posixOnly, async (t) => {
  const tree = fetchTree(t);
  mkdirSync(tree.fetchDir, { recursive: true });
  const manifest = join(tree.root, "bin", "release.json"), text = readFileSync(manifest, "utf8");
  writeFileSync(join(tree.fetchDir, "manifest-error.json"), JSON.stringify({
    reason: "malformed", manifestPath: manifest, exists: true, size: text.length,
    mtime: Math.floor(statSync(manifest).mtimeMs / 1000), digest: sha256(text), attemptedAt: 1700000000,
  }, null, 2));
  // The hour is already claimed, so the wrapper only reads the record and answers.
  mkdirSync(join(tree.fetchDir, "manifest", String(Math.floor(1700000000 / 3600))), { recursive: true });
  const epoch = join(tree.tmp, "epoch"); writeFileSync(epoch, "1700000000\n");

  const shimDir = join(tree.tmp, "count-shims"); mkdirSync(shimDir);
  const spawnLog = join(tree.tmp, "spawn.log"); writeFileSync(spawnLog, "");
  for (const tool of ["sed", "head", "tr"]) {
    const real = findOnPath(tool);
    write(join(shimDir, tool),
      `#!/bin/sh\nprintf '%s\\n' ${tool} >> "$SWARM_SPAWN_LOG"\n` + (real ? `exec '${real}' "$@"\n` : "exit 127\n"), 0o755);
  }
  const env = {
    ...shimEnv(tree, { SWARM_EPOCH_FILE: epoch, SWARM_SPAWN_LOG: spawnLog }),
    PATH: `${shimDir}${delimiter}${shimEnv(tree).PATH}`,
  };
  tree.run("swarm-hook.sh", ["Stop", "allow", "claude", "hooks/fixture.mjs"], env);
  const tools = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
  // The old record read added five head/tr/sed pipelines; the wrapper's own normalization
  // accounts for the rest, so a record read that is one pass adds no head and stays at the
  // normalization baseline for sed/tr.
  equal(tools.includes("head"), false, "no head per field");
  ok(tools.filter((tool) => tool === "tr").length <= 4, `tr starts: ${tools.join(",")}`);
  ok(tools.filter((tool) => tool === "sed").length <= 7, `sed starts: ${tools.join(",")}`);
});

test("a failed completion-marker write leaves the copy pending for the retry", rootOnly, async (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree), copy = join(tree.tmp, "copy");
  mkdirSync(join(copy, "bin"), { recursive: true });
  write(join(copy, ".swarm-copy-pending"), JSON.stringify({ attempt: 1, stateRoot: tree.state, fetchDir: tree.fetchDir, key: tree.key }));
  // A directory the marker rename cannot enter: the write fails, the pending stamp is removable.
  mkdirSync(join(copy, ".swarm-copy-complete"));
  chmodSync(join(copy, ".swarm-copy-complete"), 0o555);
  const args = [tree.fetchDir, tree.state, join(tree.root, "bin", "release.json"),
    join(copy, "bin", "swarm"), join(tree.state, "bin", tree.key, "swarm"), copy, "identity", ""];
  const env = { ...process.env, ...shimEnv(tree, { SWARM_FIXTURE_DIR: release }) };
  const result = spawnSync(join(tree.root, "bin", "fetch-binary.sh"), args, { cwd: tree.tmp, env, encoding: "utf8", timeout: 60000 });
  equal(result.status, 0, result.stderr);
  ok(existsSync(join(copy, "bin", "swarm")), "the launcher is published");
  ok(existsSync(join(copy, ".swarm-copy-pending")), "the pending stamp survives until the marker rename succeeds");
  deepEqual(readdirSync(join(copy, ".swarm-copy-complete")), [], "no marker temp is left in the blocked directory");
  ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes("completion-marker-write-failed"), "the write failure is recorded");
});

test("an empty uname probe is a retryable error, not a terminal unsupported host", posixOnly, (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree), blind = join(tree.tmp, "blind-probe");
  write(join(blind, "uname"), "#!/bin/sh\nexit 0\n", 0o755);
  const base = shimEnv(tree, { SWARM_FIXTURE_DIR: release });
  const probe = tree.fetcher({ ...base, PATH: `${blind}${delimiter}${base.PATH}` });
  ok(probe.status !== 0, "an unidentifiable platform fails this attempt");
  equal(existsSync(join(tree.fetchDir, "unsupported.json")), false, "no terminal record for a failed probe");
  ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes("platform-probe-failed"), "the failed probe is recorded");

  const unsupported = tree.fetcher(shimEnv(tree, { SWARM_FIXTURE_DIR: release, SWARM_FAKE_ARCH: "riscv64" }));
  equal(unsupported.status, 0, unsupported.stderr);
  const record = JSON.parse(readFileSync(join(tree.fetchDir, "unsupported.json"), "utf8"));
  equal(record.platform, "linux");
  equal(record.arch, "riscv64", "a known unsupported pair still writes the terminal record");
});

test("the fetch timing lives in one file the POSIX, Windows and copy readers take", () => {
  const file = join(bin, "fetch-limits.sh");
  ok(existsSync(file), "bin/fetch-limits.sh is the single source");
  equal(FETCH_LIMITS_ERROR, null, "the shipped file names all three keys");
  equal(FETCH_DEADLINE_S, 300, "the copy code takes the shared deadline");
  equal(FETCH_LOCK_INIT_S, 30, "the copy code takes the shared init window");
  equal(FETCH_LOCK_GRACE_S, 30, "the copy code takes the shared grace");
  const sh = readFileSync(join(bin, "fetch-binary.sh"), "utf8");
  ok(sh.includes("fetch-limits.sh"), "the POSIX fetcher sources the shared file");
  ok(!/^\s*FETCH_(?:DEADLINE|LOCK_INIT|LOCK_GRACE)_S=\d+\s*$/m.test(sh), "the POSIX fetcher restates no timing");
  const ps1 = readFileSync(join(bin, "fetch-binary.ps1"), "utf8");
  ok(ps1.includes("fetch-limits.sh"), "the Windows fetcher reads the shared file");
  ok(!/^\$(?:DeadlineSeconds|LockInitSeconds|LockGraceSeconds)\s*=\s*\d+/m.test(ps1), "the Windows fetcher restates no timing");
  // Positive-integer contract shared with fetch-binary.ps1 (-le 0 refusal): 0, missing, or non-numeric fail closed.
  equal(parseFetchLimits("FETCH_DEADLINE_S=10\nFETCH_LOCK_INIT_S=5\nFETCH_LOCK_GRACE_S=5\n").error, null);
  ok(parseFetchLimits("FETCH_DEADLINE_S=10\nFETCH_LOCK_INIT_S=0\nFETCH_LOCK_GRACE_S=5\n").error?.includes("FETCH_LOCK_INIT_S"));
  ok(parseFetchLimits("FETCH_DEADLINE_S=abc\nFETCH_LOCK_INIT_S=5\n").error?.includes("FETCH_DEADLINE_S"));
  const lockDir = swarmTempDir("fetch-lock-err-");
  try {
    equal(lockHasLiveOwner(lockDir, { limitsError: "malformed" }), true, "malformed timing preserves an initializing lock");
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test("shellWords preserves quoted spaced Windows paths for live-copy matching", () => {
  const line = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\My User\\.swarm\\plugin\\0.1.0+abc\\scripts\\swarm.mjs" --serve';
  deepEqual(shellWords(line.replace(/\\/g, "/")), [
    "C:/Program Files/nodejs/node.exe",
    "C:/Users/My User/.swarm/plugin/0.1.0+abc/scripts/swarm.mjs",
    "--serve",
  ]);
});

test("the POSIX fetcher writes completion, clears pending and reads the agy-pending marker", () => {
  const sh = readFileSync(join(bin, "fetch-binary.sh"), "utf8");
  ok(sh.includes(`mv -f "$marker_tmp" "$copy_dir/${MARKER}"`), `fetch-binary.sh must publish ${MARKER}`);
  ok(sh.includes(`rm -f "$copy_dir/${PENDING_MARKER}"`), `fetch-binary.sh must clear ${PENDING_MARKER}`);
  ok(sh.includes(`[ -f "$copy_dir/${AGY_PENDING}" ]`), `fetch-binary.sh must read ${AGY_PENDING}`);
});

test("the fetcher obeys the deadline the shared time file names", posixOnly, (t) => {
  const tree = fetchTree(t), release = releaseFiles(tree), curlLog = join(tree.tmp, "curl.log"), epoch = join(tree.tmp, "epoch");
  write(join(tree.root, "bin", "fetch-limits.sh"), "FETCH_DEADLINE_S=1\nFETCH_LOCK_INIT_S=30\nFETCH_LOCK_GRACE_S=30\n", 0o644);
  writeFileSync(curlLog, "");
  writeFileSync(epoch, "1700000000\n1700000002\n");
  const result = tree.fetcher(shimEnv(tree, { SWARM_FIXTURE_DIR: release, SWARM_CURL_LOG: curlLog, SWARM_EPOCH_FILE: epoch }));
  equal(result.status, 1, "the 1 s shared deadline expires before the asset request");
  equal(readFileSync(curlLog, "utf8"), "", "no request past the shared deadline");
  ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes("deadline exceeded before the asset request"));
});
