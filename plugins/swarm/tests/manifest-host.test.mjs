import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, match } from "node:assert/strict";
import { checkChildTopKeys, checkHostMatch, manifestHost } from "../src/manifest-top.mjs";

test("host takes only windows or wsl", () => {
  const errors = [];
  manifestHost({ tasks: [], host: "linux" }, errors);
  match(errors[0], /host must be "windows" or "wsl"/);
});

test("a child manifest may not set host", () => {
  const errors = [];
  checkChildTopKeys({ tasks: [], host: "wsl" }, "child: ", errors);
  match(errors[0], /may not set host/);
});

test("host windows on a WSL engine is refused, naming a Windows session", () => {
  const errors = [];
  checkHostMatch("windows", errors, { platform: "linux", env: { WSL_DISTRO_NAME: "my-distro" } });
  match(errors[0], /host is "windows" but this engine runs on wsl:my-distro — dispatch this manifest from a Windows session/);
});

test("host wsl on a Windows engine is refused, naming wsl.distro", () => {
  const errors = [];
  checkHostMatch("wsl", errors, { platform: "win32", env: {} });
  match(errors[0], /host is "wsl" but this engine runs on win32:.* — set wsl\.distro in ~\/\.swarm\/config\.json, or drop the key/);
});

test("a matching host, or none, adds no error", () => {
  const errors = [];
  checkHostMatch("windows", errors, { platform: "win32", env: {} });
  checkHostMatch("wsl", errors, { platform: "linux", env: { WSL_DISTRO_NAME: "my-distro" } });
  checkHostMatch(null, errors, { platform: "linux", env: {} });
  deepEqual(errors, []);
});
