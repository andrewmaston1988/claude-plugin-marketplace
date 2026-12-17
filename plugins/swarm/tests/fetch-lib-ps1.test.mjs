// The lock owner is the PowerShell fetcher itself, so wedge recovery stops that process,
// not the cmd.exe launcher. Dot-sourced under pwsh, so this runs wherever pwsh exists.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("../bin/fetch-lib.ps1", import.meta.url));
const probe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]);
const PWSH_ONLY = { skip: (probe.error || probe.status !== 0) && "needs pwsh to dot-source the fetcher helper" };

const q = (value) => `'${value.replace(/'/g, "''")}'`;

test("the Windows owner record names the fetcher's own process, not its launcher", PWSH_ONLY, () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-ps1-lock-"));
  try {
    mkdirSync(join(dir, "lock"));
    const script = [
      `. ${q(LIB)}`,
      `$FetchDir = ${q(dir)}`,
      "$script:AttemptStart = 1",
      "if (-not (Write-OwnerRecord)) { exit 3 }",
      "[Console]::Out.WriteLine($PID)",
      "[Console]::Out.WriteLine((Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o'))",
      "[Console]::Out.WriteLine((Get-Content -LiteralPath (Join-Path $FetchDir 'lock/pid') -Raw).Trim())",
    ].join("\n");
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
    equal(r.status, 0, r.stderr || "Write-OwnerRecord failed");
    const [self, started, line] = r.stdout.trim().split(/\r?\n/);
    const record = JSON.parse(line);
    equal(record.pid, Number(self), "the pid is the downloading process, not $me.ParentProcessId");
    ok(record.startTime, "the record carries that process instance's start time");
    equal(record.startTime, started.trim(), "the start time is read for the recorded pid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
