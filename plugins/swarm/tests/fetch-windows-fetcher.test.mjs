// The Windows fetcher's error ordering, lock-owned cleanup and shared-limits refusal. The
// production scripts run under pwsh where it is installed, so these cases run on any host
// with PowerShell.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/", import.meta.url));
const probe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]);
const PWSH_ONLY = { skip: (probe.error || probe.status !== 0) && "needs pwsh to run the fetcher scripts" };
const posixPwsh = { skip: (probe.error || probe.status !== 0) ? "needs pwsh" : (process.platform === "win32" && "the fixture shims are POSIX scripts") };
const q = (value) => `'${value.replace(/'/g, "''")}'`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mode755 = { mode: 0o755 };

test("an owner-record failure is reported and releases the claimed lock", PWSH_ONLY, () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-ps1-owner-"));
  try {
    mkdirSync(join(dir, "fetch"));
    const script = [
      `. ${q(join(BIN, "fetch-lib.ps1"))}`,
      `$FetchDir = ${q(join(dir, "fetch"))}`,
      `$StateRoot = ${q(dir)}`,
      "$script:AttemptStart = 1",
      "$script:LockOwned = $false",
      "function Write-OwnerRecord { throw 'disk full' }",
      "$status = Acquire-Lock",
      "[Console]::Out.WriteLine('status=' + $status)",
      "[Console]::Out.WriteLine('lock=' + [bool](Test-Path -LiteralPath (Join-Path $FetchDir 'lock')))",
      "[Console]::Out.WriteLine('log=' + ((Get-Content -LiteralPath (Join-Path $FetchDir 'fetch.log') -Raw) -replace '`r?`n', ' '))",
    ].join("\n");
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
    equal(r.status, 0, r.stderr);
    ok(r.stdout.includes("status=1"), `the record failure is a claim failure: ${r.stdout}`);
    ok(r.stdout.includes("lock=False"), "the lock it claimed is released, not left to age out");
    ok(r.stdout.includes("owner-record-failed: disk full"), "the original error is recorded");
    ok(!r.stdout.includes("lock-busy"), "the failure is not reported as contention");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The fake tools are injected at call time through PATH, and the fixture release is a local
// directory, so the production fetcher runs offline and untouched.
test("a killed checksum download leaves no staging file after the next lock-owning run", posixPwsh, () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-ps1-sums-"));
  try {
    const shims = join(dir, "shims"), release = join(dir, "release");
    const root = join(dir, "plugin"), state = join(dir, "state"), fetchDir = join(state, "fetch", "key");
    for (const path of [shims, release, join(root, "bin"), fetchDir]) mkdirSync(path, { recursive: true });
    const payload = "#!/bin/sh\nexit 5\n";
    const asset = "swarm-windows-x64.exe";
    writeFileSync(join(release, asset), payload);
    writeFileSync(join(release, "SHA256SUMS"), `${sha256(payload)}  ${asset}\n`);
    writeFileSync(join(root, "bin", "release.json"), '{"tag":"v1.2.3"}');
    // A fetcher killed mid-checksum left this behind; only a lock-owning run may sweep it.
    const stale = join(fetchDir, "SHA256SUMS.part-dead");
    writeFileSync(stale, "stale");
    writeFileSync(join(shims, "curl.exe"), `${[
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2), url = args[args.length - 1];",
      'const name = url.endsWith("/SHA256SUMS") ? "SHA256SUMS" : url.split("/").pop();',
      'fs.copyFileSync(process.env.SWARM_FIXTURE_DIR + "/" + name, args[args.indexOf("--output") + 1]);',
      "",
    ].join("\n")}`, mode755);
    writeFileSync(join(shims, "certutil.exe"), `${[
      `#!${process.execPath}`,
      'const fs = require("node:fs"), crypto = require("node:crypto");',
      'console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[3])).digest("hex"));',
      "",
    ].join("\n")}`, mode755);

    const env = {
      ...process.env,
      PATH: `${shims}${delimiter}${process.env.PATH}`,
      SWARM_FETCH_DIR: fetchDir,
      SWARM_STATE_ROOT: state,
      SWARM_MANIFEST: join(root, "bin", "release.json"),
      SWARM_PUBLISH_PRIMARY: join(root, "bin", "swarm.exe"),
      SWARM_PUBLISH_FALLBACK: join(state, "bin", "key", "swarm.exe"),
      SWARM_RELEASE_PREFIX: "https://example.invalid/releases/download",
      SWARM_FIXTURE_DIR: release,
      PROCESSOR_ARCHITECTURE: "AMD64",
    };
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", join(BIN, "fetch-binary.ps1")], { env, encoding: "utf8", timeout: 60000 });
    equal(r.status, 0, r.stderr || r.stdout);
    equal(readFileSync(join(root, "bin", "swarm.exe"), "utf8"), payload, "the verified bytes are published");
    deepEqual(readdirSync(fetchDir).filter((name) => name.startsWith("SHA256SUMS.part-")), [], "the dead staging file is swept");
    ok(readFileSync(join(fetchDir, "fetch.log"), "utf8").includes('"outcome":"published"'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A missing limit used to become $null and fold to 0, so the fetch expired immediately.
// The fetcher must refuse before it uses any value and record which keys were absent.
test("missing shared limits are a logged configuration error, not a zero deadline", PWSH_ONLY, () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-ps1-limits-"));
  try {
    const bin = join(dir, "bin"), fetchDir = join(dir, "state", "fetch", "key");
    mkdirSync(bin);
    for (const name of ["fetch-binary.ps1", "fetch-lib.ps1"]) copyFileSync(join(BIN, name), join(bin, name));
    writeFileSync(join(bin, "fetch-limits.sh"), "FETCH_DEADLINE_S=300\n");
    const env = {
      ...process.env,
      SWARM_FETCH_DIR: fetchDir,
      SWARM_STATE_ROOT: join(dir, "state"),
      SWARM_MANIFEST: join(bin, "release.json"),
      SWARM_PUBLISH_PRIMARY: join(bin, "swarm.exe"),
      SWARM_PUBLISH_FALLBACK: join(dir, "state", "bin", "key", "swarm.exe"),
      PROCESSOR_ARCHITECTURE: "AMD64",
    };
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", join(bin, "fetch-binary.ps1")], { env, encoding: "utf8", timeout: 60000 });
    equal(r.status, 1, r.stderr || r.stdout);
    const log = readFileSync(join(fetchDir, "fetch.log"), "utf8");
    ok(log.includes("fetch-config-invalid"), log);
    ok(log.includes("FETCH_LOCK_INIT_S") && log.includes("FETCH_LOCK_GRACE_S"), log);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
