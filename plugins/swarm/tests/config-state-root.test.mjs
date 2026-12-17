// The state-root and install-key contract, kept beside config.test.mjs (which is at the
// repository's 500-line bar): one absolute state root from any cwd, for every input the
// wrapper, launcher, doctor and fetcher must agree on.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { swarmHome, fetchStateDir } from "../src/config.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "swarm-state-"));
}

// plugins/swarm itself — the base a relative SWARM_HOME resolves against. Kept in the
// `/`-separated spelling the state root uses so expectations compare byte for byte.
const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url)).replace(/[\\/]+$/, "");
const PLUGIN_ROOT_SLASHED = PLUGIN_ROOT.replaceAll("\\", "/");

// The install-key byte contract, written out independently of config.mjs: physical
// install path, `\`→`/`, repeated separators collapsed, trailing separators stripped
// while a non-root component remains, Windows ASCII lowercased, UTF-8 no BOM/newline,
// sha256 hex first 12. Calling the implementation's helper could not catch drift.
function expectedInstallKey(installPath) {
  let physical = installPath;
  try {
    physical = realpathSync.native(installPath);
  } catch {
    /* missing path: the literal normalized spelling */
  }
  const slashed = physical.replaceAll("\\", "/");
  const unc = slashed.startsWith("//") ? "//" : "";
  let text = unc + (unc ? slashed.slice(2) : slashed).replace(/\/{2,}/g, "/");
  text = text.replace(/\/+$/, "");
  if (!text) text = "/";
  else if (/^[A-Za-z]:$/.test(text)) text = `${text}/`;
  if (process.platform === "win32") text = text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

test("a relative SWARM_HOME resolves against the plugin root, never the cwd", () => {
  const dir = tmp();
  const before = process.cwd();
  try {
    process.chdir(dir);
    equal(swarmHome({ SWARM_HOME: "state" }), `${PLUGIN_ROOT_SLASHED}/state`);
  } finally {
    process.chdir(before);
    rmSync(dir, { recursive: true, force: true });
  }
});

// A Windows root-relative value (`\state`, `/mnt/c/state`) and a drive-relative value
// (`C:sw`) are not fully qualified. Node's isAbsolute/GetFullPath would accept the
// root-relative form and attach the caller's current drive, which is the split the
// plugin-root anchor exists to prevent.
test("root-relative and drive-relative SWARM_HOME values anchor beneath the plugin root", () => {
  if (process.platform === "win32") {
    equal(swarmHome({ SWARM_HOME: "\\state" }), `${PLUGIN_ROOT_SLASHED}/state`);
    equal(swarmHome({ SWARM_HOME: "/mnt/c/state" }), `${PLUGIN_ROOT_SLASHED}/mnt/c/state`);
    equal(swarmHome({ SWARM_HOME: "C:sw" }), `${PLUGIN_ROOT_SLASHED}/sw`, "the non-qualified drive prefix is stripped before the join");
  } else {
    // POSIX decides before separator normalization, so a backslash-leading name is an
    // ordinary relative name (`<plugin-root>/state`, never `/state`), and a drive form
    // is an ordinary relative name too (`<plugin-root>/C:sw`).
    equal(swarmHome({ SWARM_HOME: "\\state" }), `${PLUGIN_ROOT_SLASHED}/state`);
    equal(swarmHome({ SWARM_HOME: "/mnt/c/state" }), "/mnt/c/state", "a leading `/` is absolute on POSIX");
    equal(swarmHome({ SWARM_HOME: "C:sw" }), `${PLUGIN_ROOT_SLASHED}/C:sw`);
  }
});

// The batch wrapper resolves a UNC SWARM_HOME and exports the normalized spelling with `/`
// separators, so Node's Windows rule must treat `//server/share` as fully qualified rather
// than re-anchoring it beneath the plugin root. The platform is read once at module load, so
// this loads a fresh copy under a spoofed one.
test("a forward-slash UNC SWARM_HOME is fully qualified on Windows", async () => {
  if (process.platform === "win32") {
    equal(swarmHome({ SWARM_HOME: "//server/share/state" }), "//server/share/state");
    return;
  }
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const { swarmHome: windowsHome } = await import(`../src/config-home.mjs?unc=${Date.now()}`);
    equal(windowsHome({ SWARM_HOME: "//server/share/state" }), "//server/share/state", "the wrapper's spelling");
    equal(windowsHome({ SWARM_HOME: "\\\\server\\share\\state" }), "//server/share/state", "the native spelling");
    equal(windowsHome({ SWARM_HOME: "/mnt/c/state" }), `${PLUGIN_ROOT_SLASHED}/mnt/c/state`, "a root-relative value still anchors");
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
});

// A root input must keep its separator: `join("/", "fetch", key)` is `/fetch/<key>`,
// and a stripped-empty base would collapse it to the relative `fetch/<key>`.
test("a root SWARM_HOME keeps its separator so fetch/<key> stays beneath it", () => {
  const root = process.platform === "win32" ? "X:/" : "/";
  equal(swarmHome({ SWARM_HOME: root }), root);
  const state = fetchStateDir(PLUGIN_ROOT, { SWARM_HOME: root });
  equal(state.stateRoot, root);
  equal(state.key, expectedInstallKey(PLUGIN_ROOT));
  equal(state.fetchDir, root === "/" ? `/fetch/${state.key}` : `X:/fetch/${state.key}`);
});

test("a symlinked SWARM_HOME names the same physical state root as its target", () => {  const dir = tmp();
  try {
    const real = join(dir, "real-home");
    mkdirSync(real, { recursive: true });
    const linked = join(dir, "linked-home");
    symlinkSync(real, linked, process.platform === "win32" ? "junction" : "dir");
    equal(swarmHome({ SWARM_HOME: linked }), swarmHome({ SWARM_HOME: real }));
    ok(!swarmHome({ SWARM_HOME: linked }).includes("linked-home"), "the alias spelling is not the state root the other implementations resolve");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The routing tests spoof process.platform to exercise Windows/WSL paths while the
// filesystem stays this host's, so path arithmetic must follow the OS doing it (as
// node:path itself does) rather than a live process.platform read: otherwise their
// POSIX SWARM_HOME would be re-anchored beneath the plugin root and read as missing.
test("path rules follow the host OS, not a spoofed process.platform", () => {
  if (process.platform === "win32") return; // the spoof below is a POSIX-host concern
  const dir = tmp();
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    const plain = swarmHome({ SWARM_HOME: dir });
    Object.defineProperty(process, "platform", { value: "win32" });
    equal(swarmHome({ SWARM_HOME: dir }), plain, "an absolute POSIX SWARM_HOME stays absolute while routing thinks Windows");
    equal(swarmHome({ SWARM_HOME: "state" }), `${PLUGIN_ROOT_SLASHED}/state`);
  } finally {
    Object.defineProperty(process, "platform", descriptor);
    rmSync(dir, { recursive: true, force: true });
  }
});

// The install key is the PHYSICAL install path, so a spaced directory and a symlink
// alias of it key the same fetch state (one lock, one log, one publish fallback).
test("fetchStateDir keys a spaced and a symlinked install by the physical path", () => {
  const dir = tmp();
  try {
    const install = join(dir, "swarm install"); // a spaced plugin root
    mkdirSync(join(install, "src"), { recursive: true });
    const alias = join(dir, "alias");
    symlinkSync(install, alias, process.platform === "win32" ? "junction" : "dir");
    const home = join(dir, "home");
    const direct = fetchStateDir(install, { SWARM_HOME: home });
    const linked = fetchStateDir(alias, { SWARM_HOME: home });
    equal(direct.key, expectedInstallKey(install));
    equal(linked.key, direct.key, "a symlink alias must key the install it resolves to");
    equal(direct.key.length, 12);
    ok(/^[0-9a-f]{12}$/.test(direct.key), `the key is lowercase hex, got ${direct.key}`);
    ok(isAbsolute(direct.stateRoot));
    equal(direct.fetchDir, `${direct.stateRoot}/fetch/${direct.key}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Node and the Rust launcher must agree on an absolute SWARM_HOME whose `..` sits above a
// directory that does not exist: realpath cannot resolve it, so the lexical collapse is
// the only spelling both can produce.
test("an absolute SWARM_HOME collapses .. lexically when realpath cannot", () => {
  const dir = tmp();
  try {
    const real = join(dir, "real");
    mkdirSync(real, { recursive: true });
    const absent = `${dir}/missing/../real`;
    equal(swarmHome({ SWARM_HOME: absent }), real.replaceAll("\\", "/"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
