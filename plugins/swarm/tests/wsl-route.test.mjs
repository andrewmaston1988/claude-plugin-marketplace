import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { affinityFor, readManifestHost, shouldForward } from "../src/wsl/route.mjs";

const cfg = { wsl: { distro: "my-distro" } };

function fixture() {
  return mkdtempSync(join(tmpdir(), "swarm-wsl-route-"));
}

function runDir({ host } = {}) {
  const dir = join(fixture(), "run");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), "{}\n");
  if (host) writeFileSync(join(dir, "wsl.json"), JSON.stringify({ host, pathMap: [], pushed: {}, failures: [] }));
  return dir;
}

function lockedRunDir(host) {
  const dir = join(fixture(), "run");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "engine.lock"), `2026-11-20T10:00:00.000Z 4242 ${host}\n`);
  return dir;
}

function repoWithManifest(name, body) {
  const cwd = fixture();
  mkdirSync(join(cwd, ".swarm", "manifests"), { recursive: true });
  writeFileSync(join(cwd, ".swarm", "manifests", `${name}.json`), JSON.stringify(body));
  return cwd;
}

test("a run dir started on Windows resumes locally and says so", () => {
  deepEqual(affinityFor(runDir(), null), { route: "local", notice: "resuming on Windows, where this run started", refusal: null });
});

test("host windows is never forwarded", () => {
  equal(shouldForward("run", cfg, { platform: "win32", env: {}, host: "windows" }), false);
  equal(shouldForward("validate", cfg, { platform: "win32", env: {}, host: "windows" }), false);
});

test("readManifestHost reads the key through a registry name", () => {
  const cwd = repoWithManifest("windows-build", { host: "windows" });
  equal(readManifestHost("run", ["windows-build"], cwd), "windows");
  equal(readManifestHost("status", [runDir()], cwd), null);
});

test("a run started in WSL is not resumed on Windows", () => {
  match(affinityFor(runDir({ host: "wsl:my-distro" }), "windows").refusal, /started on wsl:my-distro; host "windows" cannot resume it/);
});

test("a crashed WSL run, with only its engine.lock left, still routes to the service", () => {
  const dir = lockedRunDir("wsl:my-distro");
  deepEqual(affinityFor(dir, null), { route: "forward", notice: null, refusal: null });
  match(affinityFor(dir, "windows").refusal, /started on wsl:my-distro; host "windows" cannot resume it/);
});

test("a crashed Windows run, with only its engine.lock left, still resumes locally", () => {
  deepEqual(affinityFor(lockedRunDir("win32:BOX"), null), { route: "local", notice: "resuming on Windows, where this run started", refusal: null });
});

test("a run started on Windows is not resumed in WSL", () => {
  match(affinityFor(runDir(), "wsl").refusal, /started on windows; host "wsl" cannot resume it/);
});

test("a different distro is refused by name", () => {
  throws(() => shouldForward("run", cfg, { platform: "linux", env: { WSL_DISTRO_NAME: "other-distro" } }), /wsl\.distro/);
});

test("wait is forwarded from Windows like the other run-dir commands", () => {
  equal(shouldForward("wait", cfg, { platform: "win32", env: {} }), true);
});

test("an absent run dir leaves the route to shouldForward", () => {
  const absent = join(fixture(), "missing");
  deepEqual(affinityFor(absent, null), { route: null, notice: null, refusal: null });
  equal(shouldForward("run", cfg, { platform: "win32", env: {} }), true);
});

test("linux without WSL_DISTRO_NAME is never forwarded", () => {
  equal(shouldForward("run", cfg, { platform: "linux", env: {} }), false);
});

test("readManifestHost fails on a malformed manifest, naming the file, while a missing one is null", () => {
  const cwd = fixture();
  const manifest = join(cwd, "broken.json");
  writeFileSync(manifest, '{"host": "windows"}\ntrailing line');
  throws(
    () => readManifestHost("run", [manifest], cwd),
    (err) => err.message.includes(manifest) && /not valid JSON/.test(err.message) && !err.message.startsWith("swarm:"),
  );
  // ENOENT still reads as "no manifest here" — the engine reports a missing one itself.
  equal(readManifestHost("run", [join(cwd, "absent.json")], cwd), null);
});

test("readManifestHost propagates a read error instead of failing open", () => {
  const manifest = join(fixture(), "manifest.json");
  mkdirSync(manifest);
  throws(() => readManifestHost("run", [manifest], fixture()), { code: "EISDIR" });
});

test("a run path that is a file is treated as absent", () => {
  const file = join(fixture(), "run");
  writeFileSync(file, "{}\n");
  equal(affinityFor(file, null).route, null);
});
