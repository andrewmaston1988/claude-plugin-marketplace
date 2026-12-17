// Antigravity's vendored registration: installed from a pending copy, completed by the
// in-distro fetch through the resolved Node 22 executable.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { install } from "../src/wsl/lifecycle.mjs";
import { PLUGIN_DIR } from "../src/wsl/plugin-copy.mjs";
import { shq } from "../src/wsl/distro.mjs";
import { winToWsl } from "../src/wsl/paths.mjs";
import { ANTIGRAVITY_ON, CFG, fakeDistro, installWith } from "./helpers/wsl-lifecycle-fixture.mjs";

const COPY_JS = /printf %s (\S+) \| base64 -d/;
const decodeWrite = (script) => Buffer.from(COPY_JS.exec(script)[1], "base64").toString();

// The agy step runs for real under a POSIX shell, against a fake agy that vendors the copy the
// way the real one does, so the registration record is exercised, not just its text.
function agyDistro({ copy, home, calls, version = "0.2.0", agyOnPath = true, nodePath = "/home/ubuntu/.nvm/versions/node/v22.14.0/bin/node", scripts }) {
  const bin = join(home, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "agy"), [
    "#!/bin/sh",
    `echo "$*" >> ${JSON.stringify(calls)}`,
    'mkdir -p "$HOME/.gemini/config/plugins/swarm" && cp -R "$3"/. "$HOME/.gemini/config/plugins/swarm/"',
    "",
  ].join("\n"), { mode: 0o755 });
  const inner = fakeDistro([]);
  return (distro, script) => {
    if (scripts) scripts.push(script);
    if (script.includes("nvm which 22")) return { status: 0, stdout: `${nodePath}\n`, stderr: "" };
    if (script.includes("--input-type=module")) {
      // Stand-in for ensurePluginCopy: the provider gate decides whether the destination copy
      // carries its completion request before the detached fetch starts.
      if (decodeWrite(script).includes("agy: true") && !existsSync(join(copy, ".swarm-copy-complete"))) writeFileSync(join(copy, ".swarm-agy-pending"), JSON.stringify({ identity: version, copy }));
      return { status: 0, stdout: `${copy}\n`, stderr: "" };
    }
    if (!script.includes("command -v agy")) return inner(distro, script);
    const path = agyOnPath ? `${bin}:/usr/bin:/bin` : "/usr/bin:/bin";
    return spawnSync("sh", ["-c", script], { encoding: "utf8", env: { HOME: home, PATH: path } });
  };
}

const POSIX_ONLY = { skip: process.platform === "win32" && "the distro script needs a POSIX sh" };
const AGY_VENDORED = join(".gemini", "config", "plugins", "swarm");
const AGY_RECORD = join(AGY_VENDORED, ".swarm-agy-version");
const AGY_PENDING = ".swarm-agy-pending";

// A destination copy as ensurePluginCopy leaves it before its fetch lands: the tree is there,
// the launcher is not, and the copy is pending.
function agyFixture() {
  const root = mkdtempSync(join(tmpdir(), "swarm-agy-"));
  const copy = join(root, "copy");
  mkdirSync(copy);
  for (const entry of ["src", "hooks", "bin"]) cpSync(join(PLUGIN_DIR, entry), join(copy, entry), { recursive: true });
  for (const entry of ["package.json", "config.default.json"]) cpSync(join(PLUGIN_DIR, entry), join(copy, entry));
  writeFileSync(join(copy, ".swarm-copy-pending"), JSON.stringify({ attempt: 0, stateRoot: root, fetchDir: join(root, "fetch", "0123456789ab"), key: "0123456789ab" }));
  return { root, copy, calls: join(root, "agy-calls"), record: join(root, AGY_RECORD) };
}

const agyCalls = (calls) => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
const agyRecord = (file) => JSON.parse(readFileSync(file, "utf8"));

// The completion step the in-distro fetch runs: the resolved Node 22 executable imports the
// copied lifecycle module and passes the explicit copy path and identity. A PATH that has the
// shell tools but no node proves the resolved executable is used, not a bare `node`.
function runCompletion({ copy, identity, home, path, node = process.execPath }) {
  const url = pathToFileURL(join(copy, "src", "wsl", "lifecycle.mjs")).href;
  const js = `import { completeAgyRegistration } from ${JSON.stringify(url)}; process.stdout.write(String(completeAgyRegistration(${JSON.stringify(copy)}, ${JSON.stringify(identity)})));`;
  const r = spawnSync(node, ["--input-type=module", "-"], { input: js, encoding: "utf8", env: { HOME: home, PATH: path } });
  ok(r.status === 0, `completion exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

// A bin directory with only the shell tools the registration command needs — no node, as on an
// nvm-only install where Node 22 is not on the login PATH.
function nvmOnlyPath(home) {
  const bin = join(home, "nvm-only-bin");
  mkdirSync(bin, { recursive: true });
  for (const tool of ["sh", "cat", "mkdir", "cp", "mv"]) {
    symlinkSync(["/usr/bin", "/bin"].map((dir) => join(dir, tool)).find(existsSync), join(bin, tool));
  }
  return { dir: bin, path: `${join(home, "fake-bin")}:${bin}` };
}

test("install registers a pending copy once per identity and records complete: false", POSIX_ONLY, async () => {
  const { root, copy, calls, record } = agyFixture();
  const wsl = agyDistro({ copy, home: root, calls });
  const logs = await installWith({ version: "0.2.0", wsl });
  deepEqual(agyCalls(calls), [`plugin install ${copy}`]);
  ok(existsSync(join(copy, AGY_PENDING)), "the gated copy carries its completion request before the fetch");
  deepEqual(agyRecord(record), { identity: "0.2.0", complete: false }, "a pending copy registers incomplete");
  ok(logs.some((l) => l.includes("swarm plugin 0.2.0 installed into the my-distro agy")), logs.join("\n"));

  await installWith({ version: "0.2.0", wsl });
  equal(agyCalls(calls).length, 1, "a record naming this identity must not be reinstalled");

  await installWith({ version: "0.3.0", wsl });
  equal(agyCalls(calls).length, 2, "a new identity must replace the stale vendored copy");
  deepEqual(agyRecord(record), { identity: "0.3.0", complete: false });
});

// Enabling antigravity after the in-distro fetch already completed the copy leaves no fetch
// to run the completion step, so the install-time registration must record complete itself.
test("install registers an already-complete copy as complete", POSIX_ONLY, async () => {
  const { root, copy, calls, record } = agyFixture();
  const wsl = agyDistro({ copy, home: root, calls });
  await installWith({ cfg: CFG, version: "0.2.0", wsl });
  equal(agyCalls(calls).length, 0, "antigravity is off for the first install");

  mkdirSync(join(copy, "bin"), { recursive: true });
  writeFileSync(join(copy, "bin", "swarm"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(copy, ".swarm-copy-complete"), "0.2.0\n");
  rmSync(join(copy, ".swarm-copy-pending"), { force: true });

  await installWith({ version: "0.2.0", wsl });
  deepEqual(agyCalls(calls), [`plugin install ${copy}`]);
  deepEqual(agyRecord(record), { identity: "0.2.0", complete: true }, "the complete copy registers complete");
  ok(!existsSync(join(copy, AGY_PENDING)), "no completion request is left for a fetch that will never run");

  await installWith({ version: "0.2.0", wsl });
  equal(agyCalls(calls).length, 1, "the completed identity is not reinstalled");
});

test("install records complete: false when agy is absent", POSIX_ONLY, async () => {
  const { root, copy, calls, record } = agyFixture();
  const logs = await installWith({ version: "0.2.0", wsl: agyDistro({ copy, home: root, calls, agyOnPath: false }) });
  deepEqual(agyCalls(calls), []);
  deepEqual(agyRecord(record), { identity: "0.2.0", complete: false }, "a zero-exit agy-absent is not a completion");
  ok(logs.some((l) => l.includes("agy is not on the my-distro login PATH")), logs.join("\n"));
});

test("install leaves agy alone and passes the gate as false when antigravity is not enabled", async () => {
  const { root, copy, calls } = agyFixture();
  const scripts = [];
  await installWith({ cfg: CFG, version: "0.2.0", wsl: agyDistro({ copy, home: root, calls, scripts }) });
  deepEqual(agyCalls(calls), []);
  ok(!scripts.some((s) => s.includes("command -v agy")), "no agy step without the antigravity provider");
  ok(!existsSync(join(copy, AGY_PENDING)), "no completion request is written with the gate off");
  const copyJs = decodeWrite(scripts.find((s) => s.includes("--input-type=module")));
  ok(copyJs.includes("agy: false"), copyJs);
});

test("install runs the copy under the resolved Node with the unit's and shim's SWARM_HOME", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "copy-args-token");
  const scripts = [];
  await install({ cfg: ANTIGRAVITY_ON, home, platform: "linux", version: "0.2.0", wsl: fakeDistro(scripts, { nodePath: process.execPath }), health: async () => { throw new Error("not running"); }, clipboard: () => {}, log: () => {} });
  const copyCall = scripts.find((s) => s.includes("--input-type=module"));
  ok(copyCall.includes(`SWARM_HOME=${shq(winToWsl(home))}`), copyCall);
  ok(copyCall.includes(`${shq(process.execPath)} --input-type=module`), "the resolved Node 22 runs the copy");
  ok(!copyCall.includes(" node --input-type=module"), "never a bare node");
  ok(decodeWrite(copyCall).includes("agy: true"), "the gate travels into the copy");
  const unitWrite = scripts.find((s) => s.includes("base64 -d > ~/.config/systemd/user/swarm-service.service "));
  ok(decodeWrite(unitWrite).includes(`SWARM_HOME=${winToWsl(home)}`), "the unit's SWARM_HOME");
  const shimWrite = scripts.find((s) => s.includes("base64 -d > ~/.local/bin/swarm-service "));
  ok(decodeWrite(shimWrite).includes(`SWARM_HOME=${shq(winToWsl(home))}`), "the shim's SWARM_HOME");
});

test("the fetch completion re-registers a pending copy and only then records complete: true", POSIX_ONLY, async () => {
  const { root, copy, calls, record } = agyFixture();
  const wsl = agyDistro({ copy, home: root, calls, nodePath: process.execPath });
  await installWith({ version: "0.2.0", wsl });
  deepEqual(agyRecord(record), { identity: "0.2.0", complete: false });
  ok(existsSync(join(copy, AGY_PENDING)));
  equal(agyCalls(calls).length, 1);

  const { dir, path } = nvmOnlyPath(root);
  ok(!existsSync(join(dir, "node")), "no node on the completion PATH, as on an nvm-only install");
  writeFileSync(join(copy, "refreshed-since-registration"), "1");
  equal(runCompletion({ copy, identity: "0.2.0", home: root, path }), "agy-registered");
  equal(agyCalls(calls).length, 2, "completion re-runs agy to refresh the vendored tree");
  ok(existsSync(join(root, AGY_VENDORED, "refreshed-since-registration")), "agy vendors the refreshed copy");
  deepEqual(agyRecord(record), { identity: "0.2.0", complete: true });
  ok(!existsSync(join(copy, AGY_PENDING)), "the request is consumed");

  await installWith({ version: "0.2.0", wsl });
  deepEqual(agyRecord(record), { identity: "0.2.0", complete: true }, "a later host registration must not downgrade a completion");
  equal(agyCalls(calls).length, 2, "the completed identity is not reinstalled");
});

test("completion without a request runs no agy, and an absent agy leaves complete: false", POSIX_ONLY, () => {
  const { root, copy, calls, record } = agyFixture();
  equal(runCompletion({ copy, identity: "0.2.0", home: root, path: "/usr/bin:/bin" }), "null");
  equal(agyCalls(calls).length, 0, "no request, no registration");

  writeFileSync(join(copy, AGY_PENDING), JSON.stringify({ identity: "0.2.0", copy }));
  mkdirSync(join(root, AGY_VENDORED), { recursive: true });
  writeFileSync(record, JSON.stringify({ identity: "0.2.0", complete: false }));
  equal(runCompletion({ copy, identity: "0.2.0", home: root, path: "/usr/bin:/bin" }), "agy-absent");
  deepEqual(agyRecord(record), { identity: "0.2.0", complete: false });
  ok(existsSync(join(copy, AGY_PENDING)), "an absent agy keeps the request for a later retry");

  writeFileSync(record, JSON.stringify({ identity: "0.2.0", complete: true }));
  equal(runCompletion({ copy, identity: "0.2.0", home: root, path: "/usr/bin:/bin" }), "agy-current");
  ok(!existsSync(join(copy, AGY_PENDING)), "an already-complete record consumes the request");
});
