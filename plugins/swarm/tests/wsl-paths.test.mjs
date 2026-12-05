import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { hostId, isWindowsPath, winToWsl, wslToWin } from "../src/wsl/paths.mjs";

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
