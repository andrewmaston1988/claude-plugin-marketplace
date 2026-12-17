import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { swarmHome } from "../src/config.mjs";
import { handleExec } from "../src/wsl/exec.mjs";
import { pluginIdentity } from "../src/wsl/plugin-copy.mjs";
import { call, fixture, text, toLocal } from "./helpers/wsl-exec-fixture.mjs";

// The one-object fetch seam. Direct handleExec callers inject it so a fresh plugin identity reaches
// copy sync without attempting the production detached spawn; it records each call it receives.
function fetchSeam() {
  const calls = [];
  return { calls, _startFetch: async (spec) => { calls.push(spec); } };
}

test("a repo outside allowedRoots is refused before any clone", async () => {
  const f = fixture();
  const elsewhere = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-roots-"));
  writeFileSync(f.configPath, JSON.stringify({ allowedRoots: [elsewhere], wsl: { distro: "test", cloneRoot: "~/clones" } }));

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("must not run");', pushed: false });

  equal(code, 1);
  match(text(lines, "err").join("\n"), new RegExp(f.logical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  equal(text(lines, "out").length, 0);
  ok(!existsSync(f.clonePath));
});

test("a request's configPath is ignored: the service's own config gates the repo and its directory is the engine's swarm home", async () => {
  const f = fixture();
  const elsewhere = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-config-"));
  const requested = join(elsewhere, "config.json");
  writeFileSync(requested, JSON.stringify({ allowedRoots: [elsewhere], wsl: { distro: "test", cloneRoot: "~/clones" } }));
  const stub = 'console.log("home: " + process.env.SWARM_HOME);';

  const { code, lines } = await call(f, { cmd: "run", stub, configPath: requested });

  equal(code, 0, JSON.stringify(lines));
  // The engine gets the one normalized home spelling, not the config path's native one.
  equal(text(lines, "out").find((l) => l.startsWith("home: ")), `home: ${swarmHome({ SWARM_HOME: dirname(f.configPath) })}`);
});

test("a plugin root outside the plugin cache and allowedRoots is refused before it is copied", async () => {
  const f = fixture();
  const elsewhere = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-roots-"));
  const repos = join(f.base, "repos");
  writeFileSync(f.configPath, JSON.stringify({ allowedRoots: [repos], wsl: { distro: "test", cloneRoot: "~/clones" } }));
  f.pluginRoot = join(elsewhere, "plugin");
  mkdirSync(join(f.pluginRoot, "scripts"), { recursive: true });

  const { code, lines } = await call(f, { cmd: "run", stub: 'console.log("must not run");', pushed: false });

  equal(code, 1);
  match(text(lines, "err").join("\n"), new RegExp(`plugin root .*${basename(elsewhere)}.* is not under`));
  equal(text(lines, "out").length, 0);
  ok(!existsSync(join(homedir(), ".swarm", "plugin", pluginIdentity(f.pluginRoot))));
});

test("a plugin root under the Windows plugin cache is accepted without an allowedRoots entry", async () => {
  const f = fixture();
  const home = join(f.base, ".swarm");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ allowedRoots: [join(f.base, "repos")], wsl: { distro: "test", cloneRoot: "~/clones" } }));
  process.env.SWARM_HOME = home;
  f.pluginRoot = join(f.base, ".claude", "plugins", "swarm");
  mkdirSync(join(f.pluginRoot, "scripts"), { recursive: true });

  const { code, lines } = await call(f, { cmd: "run", stub: 'console.log("ran");' });

  equal(code, 0, JSON.stringify(lines));
  deepEqual(text(lines, "out"), ["ran"]);
});

test("the plugin copy is keyed by the identity the service computes, never by the request's version", async () => {
  const f = fixture();
  const stub = 'console.log("plugin: " + process.env.SWARM_LEAF_PLUGIN_DIR);';

  const { code, lines } = await call(f, { cmd: "run", stub, version: "caller-chosen" });

  equal(code, 0, JSON.stringify(lines));
  const copy = text(lines, "out").find((l) => l.startsWith("plugin: ")).slice("plugin: ".length);
  equal(basename(copy), pluginIdentity(f.pluginRoot));
});

test("a repo under an enabled provider's allowedRoots passes with no top-level list", async () => {
  const f = fixture();
  writeFileSync(f.configPath, JSON.stringify({ providers: { claude: { allowedRoots: [f.base] } }, wsl: { distro: "test", cloneRoot: "~/clones" } }));

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("ok");' });

  equal(code, 0, JSON.stringify(lines));
});

test("a disabled provider's allowedRoots do not admit a repo", async () => {
  const f = fixture();
  const elsewhere = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-roots-"));
  writeFileSync(f.configPath, JSON.stringify({
    providers: { claude: { allowedRoots: [elsewhere] }, codex: { enabled: false, allowedRoots: [f.base] } },
    wsl: { distro: "test", cloneRoot: "~/clones" },
  }));

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("must not run");', pushed: false });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /not under any allowedRoots entry/);
  ok(!existsSync(f.clonePath));
});

test("different Windows configs derive to different files, each holding its own allowedRoots", async () => {
  const f = fixture();
  const stub = `console.log("cfg: " + process.env.SWARM_CONFIG);`;
  const configPathOf = (r) => text(r.lines, "out").find((l) => l.startsWith("cfg: ")).slice(5);

  const first = await call(f, { cmd: "run", argv: ["m.json"], stub });
  writeFileSync(f.configPath, JSON.stringify({ allowedRoots: [f.base, "/another/root"], wsl: { distro: "test", cloneRoot: "~/clones" } }));
  const second = await call(f, { cmd: "run", argv: ["m.json"], stub });

  equal(first.code, 0, JSON.stringify(first.lines));
  equal(second.code, 0, JSON.stringify(second.lines));
  const [a, b] = [configPathOf(first), configPathOf(second)];
  ok(a !== b, "two configs share one derived file");
  match(basename(a), /^config-[0-9a-f]{16}\.json$/);
  const snapshotRoot = join(homedir(), ".swarm-service", "snapshots");
  const stableRoots = (file) => JSON.parse(readFileSync(file, "utf8")).allowedRoots.filter((path) => !path.startsWith(snapshotRoot));
  deepEqual(stableRoots(a), [f.base, realpathSync(f.clonePath)]);
  deepEqual(stableRoots(b), [f.base, realpathSync(f.clonePath), "/another/root"]);
});

test("a request sweeps derived configs untouched for over a week and keeps newer ones", async () => {
  const f = fixture();
  const dir = join(homedir(), ".swarm-service");
  mkdirSync(dir, { recursive: true });
  const day = 24 * 60 * 60 * 1000;
  const aged = (name, days) => {
    const file = join(dir, name);
    writeFileSync(file, "{}");
    const when = new Date(Date.now() - days * day);
    utimesSync(file, when, when);
    return file;
  };
  const stale = aged("config-00000000000000aa.json", 8);
  const recent = aged("config-00000000000000bb.json", 6);
  const unrelated = aged("manifest-notes.json", 30);

  const r = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("ok");' });

  equal(r.code, 0, JSON.stringify(r.lines));
  ok(!existsSync(stale), "a config untouched for 8 days survived the sweep");
  ok(existsSync(recent), "a config touched 6 days ago was swept");
  ok(existsSync(unrelated), "a file that is not a derived config was swept");
});

test("a command the service does not forward is refused without spawning an engine", async () => {
  const f = fixture();
  const fetch = fetchSeam();
  let spawned = 0;

  const lines = [];
  const code = await handleExec(
    { cmd: "serve", argv: [], cwd: f.logical, version: randomUUID(), pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: f.repos },
    { emit: (l) => lines.push(l), toLocal, spawnEngine: async () => { spawned++; return 0; }, _startFetch: fetch._startFetch }
  );

  equal(code, 1);
  equal(spawned, 0);
  equal(fetch.calls.length, 0, "a refused command never reaches copy sync, so it starts no fetch");
  deepEqual(text(lines, "err"), ["swarm: the service does not run 'serve'"]);
});

test("a repo head that is not a commit id is refused before any clone", async () => {
  const f = fixture();
  f.repos = [{ ...f.repos[0], head: "--upload-pack=x" }];
  const gitCalls = [];
  const fetch = fetchSeam();

  const lines = [];
  const code = await handleExec(
    { cmd: "run", argv: ["m.json"], cwd: f.logical, version: randomUUID(), pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: f.repos },
    { emit: (l) => lines.push(l), toLocal, git: (...a) => { gitCalls.push(a); return { status: 1, stdout: "", stderr: "" }; }, spawnEngine: async () => 0, _startFetch: fetch._startFetch }
  );

  equal(code, 1);
  equal(gitCalls.length, 0);
  equal(fetch.calls.length, 1, "copy sync runs before repo validation, so its fresh identity starts one fetch");
  deepEqual(Object.keys(fetch.calls[0]).sort(),
    ["copy", "fetchDir", "identity", "manifest", "nodePath", "publishFallback", "publishPrimary", "stateRoot"]);
  equal(fetch.calls[0].nodePath, process.execPath, "the fetch takes the Node this unit runs under");
  match(text(lines, "err").join("\n"), new RegExp(f.logical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  ok(!existsSync(f.clonePath));
});

test("a repo branch that starts with a dash or is not a ref name is refused before any clone", async () => {
  for (const branch of ["--upload-pack=x", "a..b"]) {
    const f = fixture();
    f.repos = [{ ...f.repos[0], branch }];

    const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("must not run");', pushed: false });

    equal(code, 1, branch);
    match(text(lines, "err").join("\n"), /refusing/);
    equal(text(lines, "out").length, 0);
    ok(!existsSync(f.clonePath), branch);
  }
});

test("a repo logical path with a dot segment is refused before any clone", async () => {
  const f = fixture({ allowedRoots: ["C:/code"] });
  f.repos = [{ ...f.repos[0], logical: "C:/code/x/.." }];
  const gitCalls = [];
  const fetch = fetchSeam();

  const lines = [];
  const code = await handleExec(
    { cmd: "run", argv: ["m.json"], cwd: f.logical, version: randomUUID(), pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: f.repos },
    { emit: (l) => lines.push(l), toLocal, git: (...a) => { gitCalls.push(a); return { status: 0, stdout: "", stderr: "" }; }, spawnEngine: async () => 0, _startFetch: fetch._startFetch }
  );

  equal(code, 1);
  equal(gitCalls.length, 0);
  equal(fetch.calls.length, 1, "copy sync runs before the path refusal, so its fresh identity starts one fetch");
  deepEqual(text(lines, "err"), ["swarm: refusing C:/code/x/..: its path has a . or .. segment"]);
});
