// The distro-local legacy tree root every forwarded request carries. SWARM_HOME on the service is the
// mounted Windows home while a configured treeRoot expands inside the distro, so the distro's own
// <homedir>/.swarm/worktrees is a root no other input names. It travels as one JSON array, the same
// encoding SWARM_LANDED_BASES uses, on every forwarded command — not only prune.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { distroLegacyTreeRoots } from "../src/wsl/service-lookup.mjs";
import { askFixture, call, fixture } from "./helpers/wsl-exec-fixture.mjs";

const distroLegacyTreeRoot = (home = homedir()) => posix.join(home, ".swarm/worktrees");

// Run one forwarded command with a fake engine and hand back the env it was spawned with.
async function engineEnv(f, options) {
  let seen;
  const seams = {
    ...(options.seams ?? {}),
    spawnEngine: async ({ env }) => {
      seen = env;
      return 0;
    },
  };
  const result = await call(f, { stub: "", ...options, seams });
  return { ...result, env: seen };
}

test("every forwarded request carries the distro's legacy tree root as a JSON array", async () => {
  const expected = [distroLegacyTreeRoot()];

  const validate = await engineEnv(fixture(), { cmd: "validate", argv: [] });
  equal(validate.code, 0, JSON.stringify(validate.lines));
  deepEqual(JSON.parse(validate.env.SWARM_LEGACY_TREE_ROOTS), expected);

  const run = await engineEnv(fixture(), { cmd: "run", argv: ["m.json"], stub: "" });
  equal(run.code, 0, JSON.stringify(run.lines));
  deepEqual(JSON.parse(run.env.SWARM_LEGACY_TREE_ROOTS), expected);

  const askF = await askFixture("");
  const ask = await engineEnv(askF.f, { cmd: "ask", argv: [askF.f.requesterDir, "leaf", "why?"], stub: "" });
  equal(ask.code, 0, JSON.stringify(ask.lines));
  deepEqual(JSON.parse(ask.env.SWARM_LEGACY_TREE_ROOTS), expected);

  const pruneF = await askFixture("");
  const prune = await engineEnv(pruneF.f, { cmd: "prune", argv: [pruneF.f.requesterDir], stub: "" });
  equal(prune.code, 0, JSON.stringify(prune.lines));
  deepEqual(JSON.parse(prune.env.SWARM_LEGACY_TREE_ROOTS), expected);

  const waitF = await askFixture("");
  const wait = await engineEnv(waitF.f, { cmd: "wait", argv: [waitF.f.requesterDir], stub: "", pushed: false });
  equal(wait.code, 0, JSON.stringify(wait.lines));
  deepEqual(JSON.parse(wait.env.SWARM_LEGACY_TREE_ROOTS), expected);
});

test("a forwarded run does not leak the requester's own legacy-roots value into the engine", async () => {
  const f = fixture();
  const previous = process.env.SWARM_LEGACY_TREE_ROOTS;
  process.env.SWARM_LEGACY_TREE_ROOTS = JSON.stringify(["/requester/not/the/distro"]);
  try {
    const { code, lines, env } = await engineEnv(f, { cmd: "validate", argv: [] });
    equal(code, 0, JSON.stringify(lines));
    deepEqual(JSON.parse(env.SWARM_LEGACY_TREE_ROOTS), [distroLegacyTreeRoot()]);
  } finally {
    if (previous === undefined) delete process.env.SWARM_LEGACY_TREE_ROOTS;
    else process.env.SWARM_LEGACY_TREE_ROOTS = previous;
  }
});

// A home with a quote in it is a valid POSIX distro path, but no Windows file name may hold a double
// quote: the directory cannot be created, and the derived config the request writes under the home
// would fail before the env exists — so there the contract is asserted on the encoder itself.
test("the value is JSON-escaped when the distro home contains a quote and a backslash", async () => {
  // Valid on a POSIX distro, and exactly what a bare string-interpolated JSON literal would break on.
  const parent = mkdtempSync(join(tmpdir(), "swarm-legacy-home-"));
  const home = join(parent, 'ho"me\\x');
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    // The escaping contract is the encoder's, so assert it there; carriage of the encoded value
    // is what the test above proves on every platform.
    if (process.platform === "win32") {
      const value = distroLegacyTreeRoots(home);
      deepEqual(JSON.parse(value), [distroLegacyTreeRoot(home)]);
      ok(value.includes('\\"'), "the quote was not JSON-escaped");
      ok(value.includes("\\\\"), "the backslash was not JSON-escaped");
      return;
    }
    mkdirSync(home, { recursive: true });
    const f = fixture();
    // The distro home a forwarded request reads is os.homedir(), which follows HOME on POSIX and
    // USERPROFILE on Windows; both are pointed at the quoted home so the value is the same either way.
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const { code, lines, env } = await engineEnv(f, { cmd: "validate", argv: [] });
    equal(code, 0, JSON.stringify(lines));
    equal(typeof env.SWARM_LEGACY_TREE_ROOTS, "string");
    deepEqual(JSON.parse(env.SWARM_LEGACY_TREE_ROOTS), [distroLegacyTreeRoot(home)]);
    ok(env.SWARM_LEGACY_TREE_ROOTS.includes('\\"'), "the quote was not JSON-escaped");
    ok(env.SWARM_LEGACY_TREE_ROOTS.includes("\\\\"), "the backslash was not JSON-escaped");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(parent, { recursive: true, force: true });
  }
});
