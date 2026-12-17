// The batch install key is one spelling shared with Node, the POSIX wrapper and the Rust
// launcher. A UNC install is the regression: collapsing its leading `//` hashed a different
// key. Driven through the wrapper's own PowerShell under pwsh, so any host with it runs this.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const probe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]);
const PWSH_ONLY = { skip: (probe.error || probe.status !== 0) && "needs pwsh to run the wrapper's PowerShell" };
const keyOf = (spelling) => createHash("sha256").update(spelling, "utf8").digest("hex").slice(0, 12);

test("the batch install key keeps the UNC marker and normalizes one spelling", PWSH_ONLY, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-cmd-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = readFileSync(new URL("../bin/swarm-hook.cmd", import.meta.url), "utf8").replace(/\r?\n/g, "\n");
  // Only the helper definitions: everything before the resolve action, plus the call.
  const section = source.split(":SWARM_POWERSHELL\n")[1].split("\nif ($Action -eq 'resolve') {")[0];
  const script = join(dir, "key.ps1");
  writeFileSync(script, `${section}\n[Console]::Out.WriteLine((Get-InstallKey $env:SWARM_KEY_PATH))\n`);
  for (const [input, spelling] of [
    ["\\\\server\\share\\plugin", "//server/share/plugin"],
    ["C:\\Plugins\\Swarm\\", "c:/plugins/swarm"],
    ["/a//b/", "/a/b"],
  ]) {
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
      encoding: "utf8", env: { ...process.env, SWARM_KEY_PATH: input },
    });
    equal(r.status, 0, r.stderr);
    equal(r.stdout.trim(), keyOf(spelling), `${input} must hash ${spelling}`);
  }
  ok(keyOf("//server/share/plugin") !== keyOf("/server/share/plugin"), "the UNC marker changes the key");
});
