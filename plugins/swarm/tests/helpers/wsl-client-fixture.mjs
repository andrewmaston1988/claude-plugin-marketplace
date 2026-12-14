// Fixtures shared by the WSL client tests: a temp token home and a fake wsl.exe spawn.
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TOKEN = "client-test-token";

export function root() {
  return mkdtempSync(join(tmpdir(), "swarm-client-"));
}

export function writeToken() {
  const home = root();
  writeFileSync(join(home, "wsl-token"), `${TOKEN}\n`);
  return home;
}

export function cfgFor(port) {
  return { wsl: { distro: "my-distro", port } };
}

export function fakeSpawn() {
  const calls = [];
  const spawnImpl = (file, args, options) => {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  };
  return { calls, spawnImpl };
}
