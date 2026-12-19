import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { swarmTempDir } from "./helpers/isolate-home.mjs";

const bin = fileURLToPath(new URL("../bin/", import.meta.url));
const posixOnly = { skip: process.platform === "win32" && "needs a POSIX sh" };

function install(t) {
  const tmp = realpathSync(swarmTempDir("hook-wrapper-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'plugin "root" & space');
  const state = join(tmp, "state root");
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(join(bin, "swarm-hook.sh"), join(root, "bin", "swarm-hook.sh"));
  mkdirSync(join(root, "hooks"));
  writeFileSync(join(root, "hooks", "fixture.mjs"), 'console.log("legacy target ran");\n');
  const cmd = readFileSync(join(bin, "swarm-hook.cmd"), "utf8").replace(/\r?\n/g, "\r\n");
  writeFileSync(join(root, "bin", "swarm-hook.cmd"), cmd, { mode: 0o755 });
  const env = { ...process.env, SWARM_HOME: "../state root", SWARM_LEAF: "0" };

  function run(entry, args, extra = {}) {
    const wrapper = join(root, "bin", entry);
    const [command, argv] = entry.endsWith(".cmd") ? ["/bin/sh", [wrapper, ...args]] : [wrapper, args];
    return spawnSync(command, argv, {
      cwd: tmp,
      env: { ...env, ...extra },
      input: "hook payload\n",
      encoding: "utf8",
      timeout: 10000,
    });
  }

  return { root, state, run };
}

test("POSIX wrapper reports every missing launcher outcome", posixOnly, (t) => {
  const { root, run } = install(t);
  const message = `swarm: native binary missing at ${root}/bin/swarm — reinstall the plugin or rerun its fetch`;
  const rows = [
    ["SessionStart", "deny", "claude", "1", { systemMessage: message }, ""],
    ["PostToolUse", "deny", "claude", "1", { hookSpecificOutput: {
      hookEventName: "PostToolUse", permissionDecision: "deny", permissionDecisionReason: message,
    } }, ""],
    ["PreToolUse", "deny", "antigravity", "1", { decision: "deny", reason: message }, ""],
    ["PreToolUse", "allow", "claude", "1", null, message],
    ["PreToolUse", "deny", "claude", "0", null, message],
    ["PreToolUse", "deny", "antigravity", "0", { decision: "allow" }, message],
    ["Stop", "allow", "antigravity", "1", { decision: "allow" }, message],
    ["SessionStart", "allow", "antigravity", "0", {}, message],
    ["PostToolUse", "allow", "antigravity", "0", {}, message],
  ];
  for (const entry of ["swarm-hook.sh", "swarm-hook.cmd"]) {
    for (const [event, posture, host, leaf, stdout, stderr] of rows) {
      const result = run(entry, [event, posture, host, "hooks/fixture.mjs"], { SWARM_LEAF: leaf });
      const label = [entry, event, posture, host, leaf].join(" ");
      equal(result.status, 0, result.stderr || result.error?.message);
      if (stdout === null) equal(result.stdout, "", label);
      else deepEqual(JSON.parse(result.stdout || "null"), stdout, label);
      equal(result.stderr, stderr ? `${stderr}\n` : "", label);
    }
  }
});
test("POSIX wrapper execs either published launcher with full argv", posixOnly, (t) => {
  const { root, state, run } = install(t);
  const key = createHash("sha256").update(root).digest("hex").slice(0, 12);
  const primary = join(root, "bin", "swarm");
  const publishedDir = join(state, "bin", key);
  mkdirSync(publishedDir, { recursive: true });
  const published = join(publishedDir, "swarm");
  const launcher = [
    "#!/bin/sh",
    'printf "%s\\n" "$0" "$SWARM_HOME" "$@"',
    'IFS= read -r payload && printf "%s\\n" "$payload"',
    "exit 3",
    "",
  ].join("\n");
  writeFileSync(primary, launcher, { mode: 0o755 });
  writeFileSync(published, launcher, { mode: 0o755 });

  const tail = ["./hooks/fixture.mjs", "first", "second argument"];
  const args = ["PreToolUse", "deny", "claude", ...tail];
  for (const path of [primary, published]) {
    const hot = path === primary;
    const expected = hot
      ? ["hook", "--event", args[0], "--host", args[2], "--on-missing-binary", args[1],
        "--plugin-root", `${root}/bin/..`, ...tail, "hook payload", ""]
      : ["hook", "--event", args[0], "--host", args[2], "--on-missing-binary", args[1],
        "--plugin-root", root, "--state-dir", state, ...tail, "hook payload", ""];
    const forwardedHome = hot ? "../state root" : state;
    for (const entry of ["swarm-hook.sh", "swarm-hook.cmd"]) {
      const result = run(entry, args);
      equal(result.status, 3, result.stderr || result.error?.message);
      equal(result.stdout, [path, forwardedHome, ...expected].join("\n"));
      equal(result.stderr, "");
    }
    if (path === primary) rmSync(primary);
  }
});

const SH_TOOLS = ["tr", "sed", "awk", "sha256sum", "shasum", "getent", "id", "cut"];

function findOnPath(name) {
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* keep looking */ }
  }
  return "";
}

test("POSIX wrapper hot path spawns no helper process when bin/swarm exists", posixOnly, (t) => {
  const tmp = realpathSync(swarmTempDir("hook-hot-path-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, "plugin root");
  const wrapperBin = join(root, "bin");
  mkdirSync(wrapperBin, { recursive: true });
  mkdirSync(join(root, "hooks"));
  writeFileSync(join(root, "hooks", "fixture.mjs"), 'console.log("legacy target ran");\n');
  copyFileSync(join(bin, "swarm-hook.sh"), join(wrapperBin, "swarm-hook.sh"));
  const cmd = readFileSync(join(bin, "swarm-hook.cmd"), "utf8").replace(/\r?\n/g, "\r\n");
  writeFileSync(join(wrapperBin, "swarm-hook.cmd"), cmd, { mode: 0o755 });
  // Fake launcher: reports its argv and the SWARM_HOME it inherited.
  writeFileSync(join(wrapperBin, "swarm"), [
    "#!/bin/sh",
    'printf "SWARM_HOME=%s\\n" "${SWARM_HOME-<unset>}"',
    'for arg in "$@"; do printf "arg=%s\\n" "$arg"; done',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });

  // PATH shims record every helper process the wrapper starts.
  const shimDir = join(tmp, "shims");
  mkdirSync(shimDir);
  const spawnLog = join(tmp, "spawns.log");
  writeFileSync(spawnLog, "");
  for (const tool of SH_TOOLS) {
    const real = findOnPath(tool);
    writeFileSync(
      join(shimDir, tool),
      `#!/bin/sh\nprintf '%s\\n' '${tool}' >> "$SWARM_SPAWN_LOG"\n` +
        (real ? `exec '${real}' "$@"\n` : "exit 127\n"),
      { mode: 0o755 },
    );
  }
  const env = {
    ...process.env,
    PATH: `${shimDir}${delimiter}${process.env.PATH}`,
    SWARM_SPAWN_LOG: spawnLog,
    SWARM_LEAF: "0",
  };
  delete env.SWARM_HOME;
  // Prove the shims intercept a real helper spawn before trusting an empty log.
  spawnSync("/bin/sh", ["-c", "printf x | tr x y"], { env, encoding: "utf8" });
  ok(readFileSync(spawnLog, "utf8").includes("tr"), "PATH shim intercepts tr");
  writeFileSync(spawnLog, "");

  const args = ["PreToolUse", "deny", "claude", "hooks/fixture.mjs", "first", "second argument"];
  const expected = [
    "--event", args[0], "--host", args[2], "--on-missing-binary", args[1],
    "--plugin-root", `${wrapperBin}/..`, ...args.slice(3),
  ];
  for (const entry of ["swarm-hook.sh", "swarm-hook.cmd"]) {
    const wrapper = join(wrapperBin, entry);
    const [command, argv] = entry.endsWith(".cmd")
      ? ["/bin/sh", [wrapper, ...args]]
      : [wrapper, args];
    const result = spawnSync(command, argv, { cwd: tmp, env, encoding: "utf8", timeout: 10000 });
    equal(result.status, 0, result.stderr || result.error?.message);
    equal(readFileSync(spawnLog, "utf8"), "", `${entry}: no helper process on the hot path`);
    const lines = result.stdout.trimEnd().split("\n");
    equal(lines[0], "SWARM_HOME=<unset>", `${entry}: wrapper neither computes nor exports SWARM_HOME`);
    deepEqual(
      lines.slice(1).map((line) => line.replace(/^arg=/, "")),
      ["hook", ...expected],
      `${entry}: launcher argv`,
    );
  }
});

function installHopTree(t, { withLauncher }) {
  const tmp = realpathSync(swarmTempDir("hook-cmd-hop-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, "plugin root");
  const wrapperBin = join(root, "bin");
  mkdirSync(wrapperBin, { recursive: true });
  const cmd = readFileSync(join(bin, "swarm-hook.cmd"), "utf8").replace(/\r?\n/g, "\r\n");
  writeFileSync(join(wrapperBin, "swarm-hook.cmd"), cmd, { mode: 0o755 });
  const hopLog = join(tmp, "hop.log");
  writeFileSync(hopLog, "");
  writeFileSync(join(wrapperBin, "swarm-hook.sh"), [
    "#!/bin/sh",
    'printf "hop\\n" >> "$SWARM_HOP_LOG"',
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
  if (withLauncher) {
    writeFileSync(join(wrapperBin, "swarm"), [
      "#!/bin/sh",
      'printf "SWARM_HOME=%s\\n" "${SWARM_HOME-<unset>}"',
      'for arg in "$@"; do printf "arg=%s\\n" "$arg"; done',
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
  }
  const env = {
    ...process.env,
    SWARM_HOP_LOG: hopLog,
    SWARM_LEAF: "0",
  };
  delete env.SWARM_HOME;
  function run() {
    return spawnSync("/bin/sh", [
      join(wrapperBin, "swarm-hook.cmd"),
      "Stop", "allow", "claude", "hooks/prune-nudge.mjs", "extra", "quoted arg",
    ], { cwd: tmp, env, encoding: "utf8", timeout: 10000 });
  }
  return { wrapperBin, hopLog, run };
}

test("POSIX .cmd wrapper execs bin/swarm without hopping through swarm-hook.sh", posixOnly, (t) => {
  const { wrapperBin, hopLog, run } = installHopTree(t, { withLauncher: true });
  const result = run();
  equal(result.status, 0, result.stderr || result.error?.message);
  equal(readFileSync(hopLog, "utf8"), "", "hot path never starts swarm-hook.sh");
  const lines = result.stdout.trimEnd().split("\n");
  equal(lines[0], "SWARM_HOME=<unset>");
  deepEqual(
    lines.slice(1).map((line) => line.replace(/^arg=/, "")),
    [
      "hook", "--event", "Stop", "--host", "claude", "--on-missing-binary", "allow",
      "--plugin-root", `${wrapperBin}/..`,
      "hooks/prune-nudge.mjs", "extra", "quoted arg",
    ],
  );
});
test("POSIX .cmd wrapper keeps the swarm-hook.sh fallback when bin/swarm is absent", posixOnly, (t) => {
  const { hopLog, run } = installHopTree(t, { withLauncher: false });
  const result = run();
  equal(result.status, 1, result.stderr || result.error?.message);
  equal(readFileSync(hopLog, "utf8"), "hop\n", "slow path reaches swarm-hook.sh");
});


const RELEASE_PREFIX = "https://github.com/andrewmaston1988/claude-plugin-marketplace/releases/download";
const ASSET = "swarm-linux-x64";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (path, body, mode = 0o644) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body, { mode }); };
async function waitFor(check, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await sleep(50); } throw new Error("timed out waiting for the fixture"); }
function fetchTree(t) {
  const tmp = realpathSync(swarmTempDir("hook-fetch-")), root = join(tmp, 'plugin "root" & space'), state = join(tmp, "state root");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const name of ["swarm-hook.sh", "swarm-hook.cmd"]) {
    const body = readFileSync(join(bin, name), "utf8");
    write(join(root, "bin", name), name.endsWith(".cmd") ? body.replace(/\r?\n/g, "\r\n") : body, 0o755);
  }
  for (const name of ["fetch-binary.sh", "fetch-lib.sh", "fetch-limits.sh"]) write(join(root, "bin", name), readFileSync(join(bin, name), "utf8"), 0o755);
  write(join(root, "hooks", "fixture.mjs"), 'console.log("legacy target ran");\n');
  write(join(root, "bin", "release.json"), '{"tag":"v1.2.3"}');
  const key = createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 12), fetchDir = join(state, "fetch", key);
  const env = { ...process.env, SWARM_HOME: "../state root", SWARM_LEAF: "0" };
  const argv = (entry, args) => entry.endsWith(".cmd") ? ["/bin/sh", [join(root, "bin", entry), ...args]] : [join(root, "bin", entry), args];
  const options = (extra, cwd) => ({ cwd: cwd || tmp, env: { ...env, ...extra }, input: "hook payload\n", encoding: "utf8", timeout: 30000 });
  const run = (entry, args, extra = {}, cwd) => spawnSync(...argv(entry, args), options(extra, cwd));
  const runAsync = (entry, args, extra = {}, cwd) => new Promise((resolve) => {
    const child = spawn(...argv(entry, args), options(extra, cwd));
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const paths = [fetchDir, state, join(root, "bin", "release.json"), join(root, "bin", "swarm"), join(state, "bin", key, "swarm")];
  const fetcher = (extra = {}) => spawnSync(join(root, "bin", "fetch-binary.sh"), paths, { cwd: tmp, env: { ...env, ...extra }, encoding: "utf8", timeout: 60000 });
  return { tmp, root, state, key, fetchDir, env, run, runAsync, fetcher };
}
// A fake curl injected at call time: it records the real argv (so the flags and
// the pinned release URL are asserted) and serves the fixture payload from
// SWARM_FIXTURE_DIR, emulating a 302 hop by never needing one. It honours
// --max-time the way curl does, which is what makes the shared-deadline cases
// observable without a network.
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
const source = process.env.SWARM_FIXTURE_DIR + "/" + name;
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
function releaseFiles(tree, { asset = '#!/bin/sh\necho "fetched $*"\nexit 7\n', sums } = {}) {
  const dir = join(tree.tmp, "release");
  write(join(dir, ASSET), asset, 0o755);
  write(join(dir, "SHA256SUMS"), sums ?? `${createHash("sha256").update(asset).digest("hex")}  ${ASSET}\n`, 0o644);
  return dir;
}
const curlArgs = (path) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const countSpawns = (tree) => { const log = join(tree.tmp, "spawn.log"); writeFileSync(log, ""); write(join(tree.root, "bin", "fetch-binary.sh"), '#!/bin/sh\nprintf "spawn\\n" >> "$SWARM_SPAWN_LOG"\n', 0o755); return { log, started: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length }; };

test("POSIX wrapper fetches the published launcher from a spaced root and execs it", posixOnly, async (t) => {
  const tree = fetchTree(t), dir = releaseFiles(tree), curlLog = join(tree.tmp, "curl.log");
  writeFileSync(curlLog, "");
  const env = shimEnv(tree, { SWARM_CURL_LOG: curlLog, SWARM_FIXTURE_DIR: dir }), args = ["Stop", "allow", "claude", "hooks/fixture.mjs"];
  equal(tree.run("swarm-hook.sh", args, env).status, 0);
  const target = join(tree.root, "bin", "swarm");
  await waitFor(() => existsSync(target) && existsSync(join(tree.fetchDir, "fetch.log")));
  equal(statSync(target).mode & 0o111, 0o111, "published launcher is executable");
  equal(tree.run("swarm-hook.sh", args, env).status, 7, "the wrapper execs the fetched binary");
  ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes('"outcome":"published"'));
  const calls = curlArgs(curlLog);
  equal(calls.length, 2, "one asset and one SHA256SUMS request");
  for (const call of calls) ok(["--location", "--fail", "--silent", "--show-error", "--max-time"].every((flag) => call.includes(flag)), call.join(" "));
  ok(calls[0].at(-1).endsWith("/v1.2.3/swarm-linux-x64") && calls[1].at(-1).endsWith("/v1.2.3/SHA256SUMS"), calls.map((call) => call.at(-1)).join(","));
});
test("admission starts one fetcher per 60 s bucket and never routes to Node", posixOnly, async (t) => {
  const tree = fetchTree(t), epochFile = join(tree.tmp, "epoch"), spawns = countSpawns(tree), nodeLog = join(tree.tmp, "node.log");
  writeFileSync(epochFile, "1700000000\n"); writeFileSync(nodeLog, "");
  const env = shimEnv(tree, { SWARM_EPOCH_FILE: epochFile, SWARM_SPAWN_LOG: spawns.log, SWARM_NODE_LOG: nodeLog });
  write(join(join(tree.tmp, "shims"), "node"), '#!/bin/sh\nprintf "node called\\n" >> "$SWARM_NODE_LOG"\nexit 1\n', 0o755);
  const args = ["SessionStart", "deny", "claude", "hooks/fixture.mjs"];
  const message = `swarm: native binary missing at ${tree.root}/bin/swarm — reinstall the plugin or rerun its fetch`;
  const burst = await Promise.all(Array.from({ length: 20 }, () => tree.runAsync("swarm-hook.sh", args, env)));
  for (const result of burst) { equal(result.status, 0, result.stderr); deepEqual(JSON.parse(result.stdout), { systemMessage: message }); }
  await waitFor(() => spawns.started() === 1);
  await sleep(300);
  equal(spawns.started(), 1, "one fetcher for the whole frozen bucket");
  ok(existsSync(join(tree.fetchDir, "spawn", "28333333")), "the bucket is named by the frozen epoch");
  await Promise.all(Array.from({ length: 3 }, () => tree.runAsync("swarm-hook.sh", args, env)));
  equal(spawns.started(), 1, "losers skip only the spawn");
  writeFileSync(epochFile, "1700000060\n");
  await tree.runAsync("swarm-hook.sh", args, env);
  await waitFor(() => spawns.started() === 2);
  equal(readFileSync(nodeLog, "utf8"), "", "the missing-binary path never runs Node");
});
test("unsupported platform writes one terminal record and starts no further fetch", posixOnly, async (t) => {
  const tree = fetchTree(t), epochFile = join(tree.tmp, "epoch"), curlLog = join(tree.tmp, "curl.log"), dir = releaseFiles(tree);
  writeFileSync(epochFile, "1700000000\n"); writeFileSync(curlLog, "");
  const env = shimEnv(tree, { SWARM_EPOCH_FILE: epochFile, SWARM_CURL_LOG: curlLog, SWARM_FIXTURE_DIR: dir, SWARM_FAKE_PLATFORM: "Linux", SWARM_FAKE_ARCH: "riscv64" });
  const args = ["Stop", "allow", "claude", "hooks/fixture.mjs"];
  tree.run("swarm-hook.sh", args, env);
  const record = join(tree.fetchDir, "unsupported.json");
  await waitFor(() => existsSync(record) && existsSync(join(tree.fetchDir, "fetch.log")));
  deepEqual(JSON.parse(readFileSync(record, "utf8")), { platform: "linux", arch: "riscv64", attemptedAt: 1700000000 });
  const lines = () => readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").trim().split("\n").filter(Boolean);
  equal(lines().length, 1); ok(lines()[0].includes('"outcome":"unsupported"'));
  equal(readFileSync(curlLog, "utf8"), "", "no asset or SHA256SUMS request");
  ok(!existsSync(join(tree.root, "bin", "swarm")));
  const stamp = statSync(record).mtimeMs, buckets = readdirSync(join(tree.fetchDir, "spawn")).sort();
  writeFileSync(epochFile, "1700003660\n");
  await Promise.all(Array.from({ length: 3 }, () => tree.runAsync("swarm-hook.sh", args, env)));
  await sleep(300);
  equal(lines().length, 1, "no new attempt after the minute or hour boundary");
  equal(statSync(record).mtimeMs, stamp, "the terminal record is never rewritten");
  deepEqual(readdirSync(join(tree.fetchDir, "spawn")).sort(), buckets, "no later bucket is claimed");
});

test("a missing manifest records its fingerprint, consumes the hour, and stays on the backoff", posixOnly, async (t) => {
  const tree = fetchTree(t); rmSync(join(tree.root, "bin", "release.json"));
  const epochFile = join(tree.tmp, "epoch"); writeFileSync(epochFile, "1700000000\n");
  const env = shimEnv(tree, { SWARM_EPOCH_FILE: epochFile });
  equal(tree.fetcher(env).status, 1, "a missing manifest is a metadata error");
  const record = join(tree.fetchDir, "manifest-error.json");
  deepEqual(JSON.parse(readFileSync(record, "utf8")), { reason: "missing", manifestPath: join(tree.root, "bin", "release.json"), exists: false, size: 0, mtime: 0, digest: "", attemptedAt: 1700000000 });
  ok(existsSync(join(tree.fetchDir, "manifest", "472222")), "the hour bucket exists before the record");
  ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes('"outcome":"manifest-error"'));
  const spawns = countSpawns(tree); env.SWARM_SPAWN_LOG = spawns.log;
  await tree.runAsync("swarm-hook.sh", ["Stop", "allow", "claude", "hooks/fixture.mjs"], env);
  await sleep(300);
  equal(spawns.started(), 0, "an unchanged fingerprint admits no fetcher in the same hour");
});

test("a malformed manifest is rejected and a same-size digest repair resumes the retry", posixOnly, async (t) => {
  const tree = fetchTree(t), manifest = join(tree.root, "bin", "release.json"), epochFile = join(tree.tmp, "epoch");
  writeFileSync(epochFile, "1700000000\n");
  const env = shimEnv(tree, { SWARM_EPOCH_FILE: epochFile }), malformed = '{"tag":"v1.2.3","extra":1}';
  writeFileSync(manifest, malformed); utimesSync(manifest, 1700000000, 1700000000);
  equal(tree.fetcher(env).status, 1);
  let record = JSON.parse(readFileSync(join(tree.fetchDir, "manifest-error.json"), "utf8"));
  equal(record.reason, "malformed", "a valid-looking tag in malformed JSON is rejected");
  equal(record.exists, true); equal(record.size, malformed.length); equal(record.mtime, 1700000000);
  equal(record.digest, createHash("sha256").update(malformed).digest("hex"));
  writeFileSync(manifest, ""); utimesSync(manifest, 1700000000, 1700000000);
  equal(tree.fetcher(env).status, 1);
  record = JSON.parse(readFileSync(join(tree.fetchDir, "manifest-error.json"), "utf8"));
  equal(record.exists, true); equal(record.size, 0);
  equal(record.digest, createHash("sha256").update("").digest("hex"), "a zero-byte file differs from a missing one");
  writeFileSync(manifest, malformed); utimesSync(manifest, 1700000000, 1700000000); equal(tree.fetcher(env).status, 1);
  const repaired = '{"tag":"v9.9.9"}' + " ".repeat(malformed.length - '{"tag":"v9.9.9"}'.length);
  writeFileSync(manifest, repaired); utimesSync(manifest, 1700000000, 1700000000);
  const spawns = countSpawns(tree); env.SWARM_SPAWN_LOG = spawns.log;
  await tree.runAsync("swarm-hook.sh", ["Stop", "allow", "claude", "hooks/fixture.mjs"], env);
  await waitFor(() => spawns.started() === 1);
  ok(!existsSync(join(tree.fetchDir, "manifest-error.json")), "a changed digest clears the record");
});

test("the fetch lock is claimed by mkdir: a young empty lock is untouched, an old one is reclaimed", posixOnly, async (t) => {
  const tree = fetchTree(t), dir = releaseFiles(tree), curlLog = join(tree.tmp, "curl.log"), lock = join(tree.fetchDir, "lock"), env = shimEnv(tree, { SWARM_FIXTURE_DIR: dir, SWARM_CURL_LOG: curlLog });
  writeFileSync(curlLog, "");
  mkdirSync(lock, { recursive: true });
  equal(tree.fetcher(env).status, 0, "a young recordless lock is an initializing state");
  deepEqual(readdirSync(lock), [], "the existing empty lock is never written into");
  equal(readFileSync(curlLog, "utf8"), "", "no download while another owner initializes");
  utimesSync(lock, new Date(Date.now() - 31000), new Date(Date.now() - 31000));
  equal(tree.fetcher(env).status, 0);
  await waitFor(() => existsSync(join(tree.root, "bin", "swarm")) && !existsSync(lock));
  ok(!existsSync(lock), "an old recordless lock is reclaimed and released");
});

test("a recycled PID is reclaimed while a matching live owner is left alone", posixOnly, async (t) => {
  const live = spawn("sleep", ["60"], { stdio: "ignore" }); t.after(() => live.kill("SIGKILL"));
  const start = spawnSync("ps", ["-o", "lstart=", "-p", String(live.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout.trim().replace(/\s+/g, " ");
  const first = fetchTree(t), env = shimEnv(first, { SWARM_FIXTURE_DIR: releaseFiles(first) });
  write(join(first.fetchDir, "lock", "pid"), JSON.stringify({ pid: live.pid, startTime: "not the real start", attempt: Math.floor(Date.now() / 1000) }));
  equal(first.fetcher(env).status, 0);
  await waitFor(() => existsSync(join(first.root, "bin", "swarm")), 30000);
  const second = fetchTree(t);
  write(join(second.fetchDir, "lock", "pid"), JSON.stringify({ pid: live.pid, startTime: start, attempt: Math.floor(Date.now() / 1000) }));
  write(join(second.root, "bin", "swarm"), "#!/bin/sh\nexit 0\n", 0o755);
  equal(second.fetcher(env).status, 0);
  equal(JSON.parse(readFileSync(join(second.fetchDir, "lock", "pid"), "utf8")).pid, live.pid, "a matching live owner keeps its lock");
  ok(existsSync(join(second.fetchDir, "lock")), "the live owner's lock is not removed");
});

test("the 300 s budget is shared: a nonpositive remainder issues no checksum request", posixOnly, async (t) => {
  const tree = fetchTree(t), dir = releaseFiles(tree), curlLog = join(tree.tmp, "curl.log"), epochFile = join(tree.tmp, "epoch");
  writeFileSync(epochFile, "1700000000\n1700000000\n1700000000\n1700000300\n"); writeFileSync(curlLog, "");
  tree.fetcher(shimEnv(tree, { SWARM_FIXTURE_DIR: dir, SWARM_CURL_LOG: curlLog, SWARM_EPOCH_FILE: epochFile }));
  const calls = curlArgs(curlLog);
  ok(calls.some((call) => call.at(-1).endsWith(`/${ASSET}`)), "the asset request was issued");
  ok(!calls.some((call) => call.at(-1).endsWith("/SHA256SUMS")), "no request at a nonpositive remainder");
  ok(readFileSync(join(tree.fetchDir, "fetch.log"), "utf8").includes("deadline exceeded before the SHA256SUMS request"));
  ok(!existsSync(join(tree.fetchDir, "lock")), "the owner removes its lock on expiry");
  deepEqual(readdirSync(join(tree.root, "bin")).filter((name) => name.includes(".part-")), [], "no staged file is left behind");
});

test("a slow asset shortens the checksum request's budget instead of granting a second 300 s", posixOnly, async (t) => {
  const tree = fetchTree(t), dir = releaseFiles(tree);
  const epochFile = join(tree.tmp, "epoch"), curlLog = join(tree.tmp, "curl.log");
  writeFileSync(epochFile, "1700000000\n1700000000\n1700000000\n1700000299\n"); writeFileSync(curlLog, "");
  const started = Date.now();
  tree.fetcher(shimEnv(tree, { SWARM_FIXTURE_DIR: dir, SWARM_CURL_LOG: curlLog, SWARM_EPOCH_FILE: epochFile, SWARM_ASSET_DELAY_MS: "50", SWARM_SUMS_DELAY_MS: "5000" }));
  ok(Date.now() - started < 4000, "the stalled checksum dies at the shared remainder");
  const calls = curlArgs(curlLog);
  equal(calls[0][calls[0].indexOf("--max-time") + 1], "300"); equal(calls[1][calls[1].indexOf("--max-time") + 1], "1");
});

test("both wrapper halves derive one absolute state root and install key", posixOnly, (t) => {
  const tmp = realpathSync(swarmTempDir("hook-state-")), root = join(tmp, "plugin root");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  write(join(root, "bin", "swarm-hook.sh"), readFileSync(join(bin, "swarm-hook.sh"), "utf8"), 0o755);
  write(join(root, "bin", "swarm-hook.cmd"), readFileSync(join(bin, "swarm-hook.cmd"), "utf8").replace(/\r?\n/g, "\r\n"), 0o755);
  const key = createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 12), args = ["Stop", "allow", "claude", "hooks/fixture.mjs"];
  // The no-launcher path is the one that computes the state root and key and
  // hands `--state-dir` to the launcher: the fallback publish is that proof.
  const rows = [["../state root", join(tmp, "state root")], ["X:/sw", join(root, "X:/sw")], ["\\state", join(root, "state")]];
  for (const [value, expected] of rows) {
    write(join(expected, "bin", key, "swarm"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', 0o755);
    for (const cwd of [tmp, root]) for (const entry of ["swarm-hook.sh", "swarm-hook.cmd"]) {
      const command = entry.endsWith(".cmd") ? "/bin/sh" : join(root, "bin", entry), argv = entry.endsWith(".cmd") ? [join(root, "bin", entry), ...args] : args;
      const result = spawnSync(command, argv, { cwd, env: { ...process.env, SWARM_HOME: value }, encoding: "utf8" });
      equal(result.status, 0, result.stderr);
      const out = result.stdout.split("\n");
      ok(out.includes("--state-dir") && out[out.indexOf("--state-dir") + 1] === expected, `${entry} ${value} from ${cwd}: ${result.stdout}`);
    }
    rmSync(join(expected, "bin"), { recursive: true, force: true });
  }
});

test("swarm hook and fetcher scripts retain executable git modes and checkout line endings", () => {
  const result = spawnSync("git", ["ls-files", "-s", "swarm-hook.cmd", "swarm-hook.sh", "fetch-binary.cmd", "fetch-binary.sh"], {
    cwd: bin,
    encoding: "utf8",
  });
  equal(result.status, 0, result.stderr);
  deepEqual(result.stdout.trim().split("\n").map((line) => line.split(" ")[0]), ["100755", "100755", "100755", "100755"]);
  ok(readFileSync(join(bin, "swarm-hook.cmd"), "utf8").includes("\r\n"));
  ok(!readFileSync(join(bin, "swarm-hook.sh"), "utf8").includes("\r\n"));
  ok(readFileSync(join(bin, "fetch-binary.cmd"), "utf8").includes("\r\n"));
  ok(!readFileSync(join(bin, "fetch-binary.sh"), "utf8").includes("\r\n"));
});
