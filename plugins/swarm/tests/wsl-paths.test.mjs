import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NODE22_SH, hostId, isWindowsPath, trimSep, winToWsl, wslToWin } from "../src/wsl/paths.mjs";

test("trimSep strips a trailing separator but keeps a root intact", () => {
  equal(trimSep("/"), "/");
  equal(trimSep("//"), "/");
  equal(trimSep("X:/"), "X:/", "a drive root is a root, not a trailing separator");
  equal(trimSep("/a/b/"), "/a/b");
  equal(trimSep("X:/a/"), "X:/a");
  equal(trimSep("/a/b"), "/a/b");
});

test("isWindowsPath accepts a drive letter on either separator only", () => {
  equal(isWindowsPath("C:\\a"), true);
  equal(isWindowsPath("c:/a"), true);
  equal(isWindowsPath("/mnt/c/a"), false);
});
test("winToWsl maps a drive path and leaves a non-Windows path unchanged", () => {
  equal(winToWsl("C:\\a\\b"), "/mnt/c/a/b");
  equal(winToWsl("C:/a/b"), "/mnt/c/a/b");
  equal(winToWsl("/home/u/x"), "/home/u/x");
});
test("winToWsl handles other drives and spaces", () => {
  equal(winToWsl("D:\\My Code\\x"), "/mnt/d/My Code/x");
  equal(wslToWin("/mnt/d/My Code/x"), "D:\\My Code\\x");
  equal(wslToWin("/home/u/x"), null);
  equal(winToWsl("/home/u/x"), "/home/u/x");
});
test("hostId names the distro inside WSL", () => {
  equal(hostId({ WSL_DISTRO_NAME: "my-distro" }, "h"), "wsl:my-distro");
});
test("hostId falls back to platform and hostname outside WSL", () => {
  equal(hostId({}, "box"), `${process.platform}:box`);
});

// A fake node whose -e exits as a v<major> node would on the version check.
function distroHome({ major, nvm = false }) {
  const home = mkdtempSync(join(tmpdir(), "swarm-node22-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), `#!/bin/sh\n[ ${major} -ge 22 ]\n`, { mode: 0o755 });
  if (nvm) {
    mkdirSync(join(home, ".nvm"));
    writeFileSync(join(home, ".nvm", "nvm.sh"), "nvm() { echo /nvm/v22/bin/node; }\n");
  }
  const r = spawnSync("sh", ["-c", NODE22_SH], { encoding: "utf8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
  return { bin, status: r.status, out: r.stdout.trim() };
}

test("the distro Node resolves through nvm first, else a v22+ node on the PATH", { skip: process.platform === "win32" && "needs a POSIX sh" }, () => {
  equal(distroHome({ major: 18, nvm: true }).out, "/nvm/v22/bin/node");
  const system = distroHome({ major: 22 });
  equal(system.out, join(system.bin, "node"));
  const old = distroHome({ major: 20 });
  equal(old.out, "");
  equal(old.status === 0, false);
});

test("the distro Node check runs under a real node", { skip: (process.platform === "win32" || +process.versions.node.split(".")[0] < 22) && "needs a POSIX sh and node 22+" }, () => {
  const bin = dirname(process.execPath);
  const r = spawnSync("sh", ["-c", NODE22_SH], { encoding: "utf8", env: { HOME: mkdtempSync(join(tmpdir(), "swarm-node22-")), PATH: `${bin}:/usr/bin:/bin` } });
  equal(r.stdout.trim(), join(bin, "node"));
});
