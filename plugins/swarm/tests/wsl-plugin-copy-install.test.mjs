// The install-time in-distro copy call must pass the same SWARM_HOME the service unit and
// shim are written with, or install-time and service-startup fetches derive two state roots.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install } from "../src/wsl/lifecycle.mjs";
import { shq } from "../src/wsl/distro.mjs";
import { winToWsl } from "../src/wsl/paths.mjs";

test("the install-time copy call carries the same SWARM_HOME as the unit", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-fetch-install-"));
  writeFileSync(join(home, "wsl-token"), "fetch-install-token");
  const scripts = [];
  const wsl = (distro, script) => {
    scripts.push(script);
    const stdout = script.includes("nvm which 22") ? "/home/u/.nvm/versions/node/v22.0.0/bin/node\n"
      : script.includes("--input-type=module") ? "/home/u/.swarm/plugin/1.0.0\n"
      : script.includes('"$PATH"') ? "/usr/bin:/bin\n"
      : "";
    return { status: 0, stdout, stderr: "" };
  };
  await install({
    cfg: { wsl: { distro: "my-distro" } },
    home,
    platform: "linux",
    version: "1.0.0",
    wsl,
    health: async () => { throw new Error("not running"); },
    clipboard: () => {},
    log: () => {},
  });

  const copyCall = scripts.find((script) => script.includes("--input-type=module"));
  ok(copyCall.includes(`SWARM_HOME=${shq(winToWsl(home))}`), copyCall);
  const unitWrite = scripts.find((script) => script.includes("mkdir -p ~/.config/systemd/user && printf %s "));
  const unit = Buffer.from(/printf %s (\S+) \| base64 -d > /.exec(unitWrite)[1], "base64").toString();
  ok(unit.includes(`Environment="SWARM_HOME=${winToWsl(home)}"`), unit);
});
