// The installer writes the systemd unit and shim; the pruner reads them to keep a copy. One
// spelling for both sides, or a rename leaves pruning unaware of the installed copy.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { shimText, unitText } from "../src/wsl/lifecycle.mjs";
import { SERVICE_ENTRY_REL, SERVICE_SHIM, SERVICE_SHIM_ENTRY_REL, SERVICE_UNIT_REL, isServiceEntry } from "../src/wsl/paths.mjs";
import { MARKER, pruneCopies } from "../src/wsl/plugin-copy.mjs";

const base = join(homedir(), ".swarm", "plugin");

function completeCopy(identity, mtime) {
  const copy = join(base, identity);
  mkdirSync(join(copy, "scripts"), { recursive: true });
  mkdirSync(join(copy, "bin"), { recursive: true });
  writeFileSync(join(copy, "scripts", "swarm.mjs"), "// engine\n");
  writeFileSync(join(copy, "bin", "swarm.mjs"), "// shim entry\n");
  writeFileSync(join(copy, "bin", "swarm"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(copy, MARKER), `${identity}\n`);
  utimesSync(copy, new Date(mtime), new Date(mtime));
  return copy;
}

test("one suffix matcher names both service entry points", () => {
  assert.equal(isServiceEntry(`/c/${SERVICE_ENTRY_REL}`), true);
  assert.equal(isServiceEntry(`/c/${SERVICE_SHIM_ENTRY_REL}`), true);
  assert.equal(isServiceEntry("/c/bin/swarm.mjs.bak"), false);
  assert.equal(isServiceEntry("/c/bin/fetch-binary.sh"), false);
});

test("the installer's unit and shim paths are the ones the pruner reads", () => {
  rmSync(base, { recursive: true, force: true });
  for (const rel of [SERVICE_UNIT_REL, SERVICE_SHIM]) rmSync(join(homedir(), rel), { force: true });

  const installed = completeCopy("unit-copy", 1_000);
  const older = completeCopy("older-copy", 2_000);
  const previous = completeCopy("previous-copy", 2_500);
  const newest = completeCopy("newest-copy", 3_000);

  const unitPath = join(homedir(), SERVICE_UNIT_REL);
  mkdirSync(dirname(unitPath), { recursive: true });
  writeFileSync(unitPath, unitText({
    nodePath: "/usr/bin/node",
    entry: posix.join(installed, SERVICE_ENTRY_REL),
    swarmHome: "/home/tester/.swarm",
    distro: "test",
    loginPath: "/usr/bin",
  }));
  const shimPath = join(homedir(), SERVICE_SHIM);
  mkdirSync(dirname(shimPath), { recursive: true });
  writeFileSync(shimPath, shimText({
    node: "/usr/bin/node",
    entry: posix.join(installed, SERVICE_SHIM_ENTRY_REL),
    home: "C:\\Users\\tester",
  }));

  pruneCopies(base, newest);

  assert.ok(existsSync(installed), "the copy the unit and shim name survives the prune");
  assert.ok(existsSync(previous), "the newest previous complete copy survives");
  assert.equal(existsSync(older), false, "the prune ran and removed the superseded complete copy");
});
