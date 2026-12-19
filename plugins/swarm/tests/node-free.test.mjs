import "./helpers/isolate-home.mjs";
// Structural guard (Stage 4E): proves no product path in plugins/swarm requires or spawns Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "target" || entry.name === "node_modules") continue;
      walkFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

test("no product .mjs files remain under src, scripts, hooks, statusline, serve, or bin", () => {
  const dirs = ["src", "scripts", "hooks", "statusline", "serve", "bin"];
  const found = [];
  for (const sub of dirs) {
    for (const file of walkFiles(join(PLUGIN_ROOT, sub))) {
      if (file.endsWith(".mjs")) found.push(relative(PLUGIN_ROOT, file));
    }
  }
  assert.deepEqual(found, []);
  assert.equal(existsSync(join(PLUGIN_ROOT, "bin", "swarm.mjs")), false);
});

test("package.json declares no engines.node", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.engines?.node, undefined);
});

test("Rust crate has no node.rs, no Command::new(\"node\"), and no scripts/swarm.mjs forwarder", () => {
  const rustSrc = join(PLUGIN_ROOT, "rust", "src");
  assert.equal(existsSync(join(rustSrc, "node.rs")), false);
  const violations = [];
  for (const file of walkFiles(rustSrc)) {
    if (!file.endsWith(".rs")) continue;
    const rel = relative(rustSrc, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    if (/Command::new\s*\(\s*"node"/.test(text)) violations.push(`${rel}: Command::new("node")`);
    if (/scripts\/swarm\.mjs|serve-model\.mjs/.test(text)) violations.push(`${rel}: JS entrypoint ref`);
    if (/node \{\} (?:status|grade|prune)/.test(text)) violations.push(`${rel}: node CLI nudge`);
    if (/Swarm requires Node 22/.test(text)) violations.push(`${rel}: Node 22 message`);
  }
  assert.deepEqual(violations, []);
});

test("hook tables contain no node command invocations", () => {
  const hooksJson = join(PLUGIN_ROOT, "hooks", "hooks.json");
  if (!existsSync(hooksJson)) return;
  const text = readFileSync(hooksJson, "utf8");
  assert.equal(/\bnode\b/.test(text), false, "hooks/hooks.json must not invoke node");
});

test("surviving tests import no deleted product JS modules", () => {
  const testsDir = join(PLUGIN_ROOT, "tests");
  const bad = [];
  const importRe = /(?:from|import\()\s*["'](?:\.\.\/)+(?:src|scripts|hooks|statusline|bin\/swarm\.mjs)/;
  for (const file of walkFiles(testsDir)) {
    if (!file.endsWith(".test.mjs")) continue;
    const text = readFileSync(file, "utf8");
    if (importRe.test(text)) bad.push(relative(testsDir, file));
  }
  assert.deepEqual(bad, []);
});

// Deleted-module-to-owner manifest (plan item 4, test-plan:36):
// proves every retired JS subsystem has a live native Rust owner on disk.
const DELETED_OWNERS = [
  ["bin/swarm.mjs", "rust/src/main.rs"],
  ["scripts/swarm.mjs", "rust/src/cli/mod.rs"],
  ["scripts/serve-model.mjs", "rust/src/serve/model.rs"],
  ["hooks/leaf-guard.mjs", "rust/src/hook/leaf_guard.rs"],
  ["hooks/leaf-write-guard.mjs", "rust/src/hook/leaf_write_guard.rs"],
  ["hooks/agy-hook.mjs", "rust/src/hook/agy.rs"],
  ["hooks/cursor-hook.mjs", "rust/src/hook/cursor.rs"],
  ["statusline/swarm-statusline.mjs", "rust/src/statusline.rs"],
  ["statusline/resolver.mjs", "rust/src/cli/resolve.rs"],
  ["src/scheduler.mjs", "rust/src/scheduler/mod.rs"],
  ["src/dispatch.mjs", "rust/src/dispatch.rs"],
  ["src/manifest.mjs", "rust/src/manifest/mod.rs"],
  ["src/results.mjs", "rust/src/results/mod.rs"],
  ["src/worktree.mjs", "rust/src/worktree/mod.rs"],
  ["src/prune.mjs", "rust/src/prune/mod.rs"],
  ["src/cost.mjs", "rust/src/cost/mod.rs"],
  ["src/scores.mjs", "rust/src/scores/mod.rs"],
  ["src/usage.mjs", "rust/src/usage/mod.rs"],
  ["src/config.mjs", "rust/src/config.rs"],
  ["src/migrate-home.mjs", "rust/src/cli/migrate_home.rs"],
  ["src/wsl/service.mjs", "rust/src/wsl/service.rs"],
  ["src/wsl/client.mjs", "rust/src/wsl/client.rs"],
  ["src/wsl/lifecycle.mjs", "rust/src/wsl/lifecycle.rs"],
  ["src/wsl/doctor.mjs", "rust/src/wsl/doctor.rs"],
  ["src/serve/server.mjs", "rust/src/serve/server.rs"],
];

test("every deleted JS subsystem maps to an existing Rust owner and is itself absent", () => {
  for (const [deletedRel, ownerRel] of DELETED_OWNERS) {
    assert.equal(existsSync(join(PLUGIN_ROOT, deletedRel)), false, `deleted file still exists: ${deletedRel}`);
    assert.equal(existsSync(join(PLUGIN_ROOT, ownerRel)), true, `missing Rust owner for ${deletedRel}: ${ownerRel}`);
  }
});
