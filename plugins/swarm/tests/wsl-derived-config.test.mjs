import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, throws } from "node:assert/strict";
import { readFileSync, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { deriveConfig, writeDerivedConfig } from "../src/wsl/derived-config.mjs";

const winCfg = (wsl, extra = {}) => ({
  treeRoot: null,
  notifyCmd: null,
  projects: [{ name: "p", hooks: { preToolUse: "node C:\\Users\\a\\.swarm\\guards\\no-process-kill.mjs" } }],
  wsl,
  ...extra,
});

test("derived config translates a Windows hook path and honours an override", () => {
  const derived = deriveConfig(winCfg({ distro: "my-distro" }));
  equal(derived.projects[0].hooks.preToolUse, "node /mnt/c/Users/a/.swarm/guards/no-process-kill.mjs");
  const derivedWithOverride = deriveConfig(winCfg({ distro: "my-distro", overrides: { notifyCmd: "notify-send done" } }));
  equal(derivedWithOverride.notifyCmd, "notify-send done");
});

test("derived config sets wsl to null so the engine never re-forwards", () => {
  equal(deriveConfig(winCfg({ distro: "my-distro" })).wsl, null);
});

test("derived config expands a leading ~ in treeRoot and keeps an absolute one", () => {
  equal(deriveConfig(winCfg({ distro: "my-distro" })).treeRoot, posix.join(homedir(), ".swarm/.worktrees"));
  equal(deriveConfig(winCfg({ distro: "my-distro", treeRoot: "/srv/trees" })).treeRoot, "/srv/trees");
});

test("derived config rewrites a Windows notifyCmd when it is not overridden", () => {
  const derived = deriveConfig(winCfg({ distro: "my-distro" }, { notifyCmd: "notify C:\\a\\done.cmd" }));
  equal(derived.notifyCmd, "notify /mnt/c/a/done.cmd");
});

test("derived config leaves a URL in notifyCmd alone and rewrites the drive path beside it", () => {
  const derived = deriveConfig(winCfg({ distro: "my-distro" }, { notifyCmd: "curl https://ntfy.sh/x && node C:/a/b.mjs" }));
  equal(derived.notifyCmd, "curl https://ntfy.sh/x && node /mnt/c/a/b.mjs");
});

test("a null notifyCmd override replaces the Windows value and is not rewritten", () => {
  const derived = deriveConfig(winCfg({ distro: "my-distro", overrides: { notifyCmd: null } }, { notifyCmd: "notify C:\\a\\done.cmd" }));
  equal(derived.notifyCmd, null);
});

test("an overridden projects array is taken as written, with no path rewrite", () => {
  const overrideProjects = [{ name: "q", hooks: { preToolUse: "node C:\\x\\guard.mjs" } }];
  const derived = deriveConfig(winCfg({ distro: "my-distro", overrides: { projects: overrideProjects } }));
  equal(derived.projects[0].hooks.preToolUse, "node C:\\x\\guard.mjs");
});

test("deriveConfig leaves the input config object unchanged", () => {
  const input = winCfg({ distro: "my-distro", treeRoot: "~/.swarm/worktrees", overrides: { notifyCmd: "notify-send done" } }, { notifyCmd: "n C:\\a" });
  const before = structuredClone(input);
  deriveConfig(input);
  deepEqual(input, before);
});

test("deriveConfig refuses a config with no wsl block", () => {
  throws(() => deriveConfig(winCfg(null)), /needs a wsl block/);
});

test("writeDerivedConfig creates the directory, writes the derived config and returns its path", () => {
  const path = join(mkdtempSync(join(tmpdir(), "swarm-derived-")), "nested", "config.json");
  const input = winCfg({ distro: "my-distro" });
  equal(writeDerivedConfig(deriveConfig(input), path), path);
  deepEqual(JSON.parse(readFileSync(path, "utf8")), deriveConfig(input));
});

test("writeDerivedConfig writes a file only its owner can read, as the token file is", { skip: process.platform === "win32" && "POSIX modes only" }, () => {
  const path = join(mkdtempSync(join(tmpdir(), "swarm-derived-")), "nested", "config.json");
  writeDerivedConfig(deriveConfig(winCfg({ distro: "my-distro" })), path);
  equal(statSync(path).mode & 0o777, 0o600);
  equal(statSync(join(path, "..")).mode & 0o777, 0o700);
});

test("writeDerivedConfig narrows a directory that already exists to its owner", { skip: process.platform === "win32" && "POSIX modes only" }, () => {
  const dir = join(mkdtempSync(join(tmpdir(), "swarm-derived-")), "nested");
  mkdirSync(dir, { mode: 0o755 });
  writeDerivedConfig(deriveConfig(winCfg({ distro: "my-distro" })), join(dir, "config.json"));
  equal(statSync(dir).mode & 0o777, 0o700);
});
