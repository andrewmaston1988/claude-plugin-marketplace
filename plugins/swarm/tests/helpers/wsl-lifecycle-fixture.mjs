// Shared fixtures for the WSL lifecycle suites: a recording distro and an install()
// call that never touches a real distro or the operator's home directory.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config.mjs";
import { install } from "../../src/wsl/lifecycle.mjs";

export const CFG = { wsl: { distro: "my-distro" } };

export function fakeDistro(scripts, { nodePath = "/home/ubuntu/.nvm/versions/node/v22.14.0/bin/node" } = {}) {
  return (distro, script) => {
    scripts.push(script);
    const stdout = script.includes("nvm which 22") ? `${nodePath}\n`
      : script.includes("--input-type=module") ? "/home/ubuntu/.swarm/plugin/0.1.0\n"
      : script.includes("enable-linger") ? "linger-ok\n"
      : script.includes('"$PATH"') ? "/home/ubuntu/.local/bin:/usr/bin:/bin\n"
      : "";
    return { status: 0, stdout, stderr: "" };
  };
}

export const ANTIGRAVITY_ON = (() => {
  const base = loadConfig();
  return { ...base, wsl: { distro: "my-distro" }, providers: { ...base.providers, antigravity: { ...base.providers?.antigravity, enabled: true } } };
})();

export async function installWith({ cfg = ANTIGRAVITY_ON, version, wsl, logs = [] }) {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "agy-test-token");
  await install({ cfg, home, platform: "linux", version, wsl, health: async () => { throw new Error("not running"); }, clipboard: () => {}, log: (l) => logs.push(l) });
  return logs;
}
