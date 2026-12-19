import "./helpers/isolate-home.mjs";
// Portable black-box CLI parity suite for `swarm service` subcommands.
// Zero imports from ../src/, ../scripts/, or ../hooks/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { USE_RUST, makeParityFixture, runCli } from "./helpers/rust-parity.mjs";

test("wsl parity suite imports no plugin internals", () => {
  const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
  assert.equal(self.match(/^\s*import\b.*["']\.\.\/(src|scripts|hooks)\//gm), null);
});

test("swarm service doctor, copy, and agy-complete run natively on Rust", () => {
  const { root, repo, state } = makeParityFixture({ prefix: "swarm-4d-wsl-" });
  try {
    // doctor exits 1 with teaching error when no wsl config is set (both Rust and Node)
    const doc = runCli(["service", "doctor"], { cwd: repo, state });
    assert.equal(doc.status, 1);
    assert.match(doc.stderr, /needs a wsl block/);
    if (USE_RUST) {
      assert.match(doc.stderr, /swarm-impl: rust service/);

      // Native copy + agy-complete subcommands
      const src = join(root, "fake-plugin");
      const copies = join(root, "copies");
      mkdirSync(join(src, "bin"), { recursive: true });
      writeFileSync(join(src, "package.json"), JSON.stringify({ version: "0.4.1" }));
      writeFileSync(join(src, "README.md"), "ok");

      const cp = runCli(["service", "copy", src, copies], { cwd: repo, state });
      assert.equal(cp.status, 0, cp.stderr);
      assert.match(cp.stdout, /0\.4\.1\+[0-9a-f]{12}/);
      const copyDir = cp.stdout.trim().split(/\s+/)[1];
      assert.equal(existsSync(join(copyDir, "README.md")), true);

      mkdirSync(join(copyDir, "bin"), { recursive: true });
      writeFileSync(join(copyDir, ".swarm-agy-pending"), JSON.stringify({ complete: false }));
      writeFileSync(join(copyDir, "bin", "swarm"), "#!/bin/sh\n");
      const agy = runCli(["service", "agy-complete", copyDir, "0.4.1+test"], { cwd: repo, state });
      assert.equal(agy.status, 0, agy.stderr);
      assert.match(agy.stdout, /agy-complete: true/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
