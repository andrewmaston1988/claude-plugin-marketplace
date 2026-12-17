import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok, throws } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig, wslSettings } from "../src/config.mjs";

function loadWith(config) {
  const dir = mkdtempSync(join(tmpdir(), "swarm-cfg-wsl-"));
  try {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify(config));
    return loadConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the shipped config.default.json carries wsl as null", () => {
  const shipped = JSON.parse(readFileSync(fileURLToPath(new URL("../config.default.json", import.meta.url)), "utf8"));
  ok(Object.hasOwn(shipped, "wsl"));
  equal(shipped.wsl, null);
});

test("wsl null means off", () => { equal(wslSettings(loadWith({})), null); });
test("defaults fill in", () => {
  deepEqual(wslSettings(loadWith({ wsl: { distro: "my-distro" } })),
    { distro: "my-distro", port: 7332, cloneRoot: "~/code", treeRoot: "~/.swarm/.worktrees", overrides: {} });
});
test("an unknown key inside wsl is refused by name, with the allowed keys", () => {
  throws(() => loadWith({ wsl: { distro: "d", clonRoot: "~/x" } }), /wsl has unknown key 'clonRoot' — known keys: distro, port, cloneRoot, treeRoot, overrides/);
});
test("the treeRoot default comment and refusal message name .worktrees", () => {
  const cfgSrc = readFileSync(fileURLToPath(new URL("../src/config.mjs", import.meta.url)), "utf8");
  ok(cfgSrc.includes('"default" (<swarmHome>/.worktrees)'), "the default-path comment names .worktrees");
  throws(() => loadWith({ treeRoot: "worktrees" }), /<swarmHome>\/\.worktrees/, "the refusal message names .worktrees");
});

test("bad values are refused by name", () => {
  throws(() => loadWith({ wsl: { distro: "" } }), /wsl\.distro/);
  throws(() => loadWith({ wsl: { distro: "d", port: 80 } }), /wsl\.port/);
  throws(() => loadWith({ wsl: { distro: "d", cloneRoot: "C:/x" } }), /wsl\.cloneRoot/);
  throws(() => loadWith({ wsl: { distro: "d", overrides: { allowedRoots: [] } } }), /wsl\.overrides/);
});

test("a port at the bounds is accepted and read back", () => {
  equal(wslSettings(loadWith({ wsl: { distro: "d", port: 1024 } })).port, 1024);
  equal(wslSettings(loadWith({ wsl: { distro: "d", port: 65535 } })).port, 65535);
  throws(() => loadWith({ wsl: { distro: "d", port: 65536 } }), /wsl\.port/);
});

test("a path that is neither absolute nor home-relative is refused for treeRoot too", () => {
  throws(() => loadWith({ wsl: { distro: "d", treeRoot: "worktrees" } }), /wsl\.treeRoot/);
  equal(wslSettings(loadWith({ wsl: { distro: "d", treeRoot: "/srv/trees" } })).treeRoot, "/srv/trees");
});

test("overrides are read back when each key passes its own validator", () => {
  const cfg = loadWith({ wsl: { distro: "d", overrides: {
    projects: [{ name: "myrepo", hooks: { preToolUse: "cmd" } }],
    notifyCmd: null,
    claudePath: "claude",
    mcp: { off: ["blender"] },
  } } });
  deepEqual(wslSettings(cfg).overrides, {
    projects: [{ name: "myrepo", hooks: { preToolUse: "cmd" } }],
    notifyCmd: null,
    claudePath: "claude",
    mcp: { off: ["blender"] },
  });
});

test("an override that fails its key's validator is refused under its wsl.overrides path", () => {
  throws(() => loadWith({ wsl: { distro: "d", overrides: { projects: [{ hooks: {} }] } } }), /wsl\.overrides\.projects/);
  throws(() => loadWith({ wsl: { distro: "d", overrides: { mcp: { on: "blender" } } } }), /wsl\.overrides\.mcp/);
  throws(() => loadWith({ wsl: { distro: "d", overrides: { claudePath: "" } } }), /wsl\.overrides\.claudePath/);
});
