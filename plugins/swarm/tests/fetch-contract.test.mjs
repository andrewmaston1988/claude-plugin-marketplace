// The installed fetchers cannot import scripts/release-contract.mjs, so these tests pin
// their spelling to it and run each fetcher's manifest validator over one tag corpus. The
// contract decides which tags are accepted, so neither reading can drift alone.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_REPO, SUMS_ASSET, TAG_EXAMPLES, downloadBase, isValidTag } from "../../../scripts/release-contract.mjs";

const BIN = fileURLToPath(new URL("../bin/", import.meta.url));
const TAGS = [...TAG_EXAMPLES.accepted, ...TAG_EXAMPLES.rejected];
const EXPECTED = TAGS.map((tag) => (isValidTag(tag) ? "accept" : "reject"));

const haveSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const havePwsh = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;

test("both fetchers assign the contract repository and checksum asset", () => {
  const sh = readFileSync(join(BIN, "fetch-binary.sh"), "utf8");
  ok(sh.includes(downloadBase(DEFAULT_REPO)), `fetch-binary.sh does not request ${downloadBase(DEFAULT_REPO)}`);
  ok(new RegExp(`^sums_asset=${SUMS_ASSET}$`, "m").test(sh), `fetch-binary.sh does not assign sums_asset=${SUMS_ASSET}`);

  const ps1 = readFileSync(join(BIN, "fetch-binary.ps1"), "utf8");
  ok(ps1.includes(downloadBase(DEFAULT_REPO)), `fetch-binary.ps1 does not request ${downloadBase(DEFAULT_REPO)}`);
  ok(new RegExp(`^\\$SumsAsset\\s*=\\s*'${SUMS_ASSET}'$`, "m").test(ps1), `fetch-binary.ps1 does not assign $SumsAsset = '${SUMS_ASSET}'`);
});

test("the POSIX fetcher accepts exactly the contract's tag examples", { skip: !haveSh && "needs a POSIX sh" }, () => {
  ok(EXPECTED.includes("accept") && EXPECTED.includes("reject"), "the corpus exercises both sides");
  const dir = mkdtempSync(join(tmpdir(), "swarm-contract-sh-"));
  try {
    const script = [
      '. "$1"',
      "manifest_path=$2",
      "shift 2",
      'for tag in "$@"; do',
      "  printf '{\"tag\":\"%s\"}' \"$tag\" > \"$manifest_path\"",
      "  if validate_manifest; then printf 'accept\\n'; else printf 'reject\\n'; fi",
      "done",
    ].join("\n");
    const r = spawnSync("sh", ["-c", script, "sh", join(BIN, "fetch-lib.sh"), join(dir, "release.json"), ...TAGS], { encoding: "utf8" });
    equal(r.status, 0, r.stderr);
    deepEqual(r.stdout.split(/\r?\n/).filter(Boolean), EXPECTED);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows fetcher accepts exactly the contract's tag examples", { skip: !havePwsh && "needs pwsh" }, () => {
  ok(EXPECTED.includes("accept") && EXPECTED.includes("reject"), "the corpus exercises both sides");
  const dir = mkdtempSync(join(tmpdir(), "swarm-contract-ps-"));
  try {
    const tagsFile = join(dir, "tags.json"), manifest = join(dir, "release.json"), script = join(dir, "probe.ps1");
    writeFileSync(tagsFile, JSON.stringify(TAGS));
    writeFileSync(script, [
      "param([string]$Lib, [string]$Tags)",
      ". $Lib",
      "$ManifestPath = $env:SWARM_MANIFEST",
      "foreach ($tag in (Get-Content -LiteralPath $Tags -Raw | ConvertFrom-Json)) {",
      '  [IO.File]::WriteAllText($ManifestPath, \'{"tag":"\' + $tag + \'"}\', [Text.UTF8Encoding]::new($false))',
      "  $r = Read-Manifest",
      '  if ($r.ok) { [Console]::Out.WriteLine("accept") } else { [Console]::Out.WriteLine("reject") }',
      "}",
    ].join("\n"));
    const env = { ...process.env, SWARM_MANIFEST: manifest };
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", script, "-Lib", join(BIN, "fetch-lib.ps1"), "-Tags", tagsFile], { env, encoding: "utf8" });
    equal(r.status, 0, r.stderr || r.stdout);
    deepEqual(r.stdout.split(/\r?\n/).filter(Boolean), EXPECTED);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
