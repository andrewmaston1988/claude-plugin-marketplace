import "./helpers/isolate-home.mjs";
// Structural guard: proves no product path in plugins/swarm requires or spawns Node.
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

test("every hook table contains no node command invocations", () => {
  const tables = walkFiles(PLUGIN_ROOT).filter((f) => f.endsWith("hooks.json"));
  assert.ok(tables.length >= 2, `expected >=2 hooks.json tables, found ${tables.length}`);
  for (const hooksJson of tables) {
    const text = readFileSync(hooksJson, "utf8");
    assert.equal(/\bnode\b/.test(text), false, `${relative(PLUGIN_ROOT, hooksJson)} must not invoke node`);
  }
});

test("user-facing docs declare no Node 22 runtime requirement", () => {
  const docs = [
    "README.md",
    "docs/platforms.md",
    "docs/dashboard-and-notifications.md",
    "skills/swarm/references/setup.md",
  ];
  for (const rel of docs) {
    const text = readFileSync(join(PLUGIN_ROOT, rel), "utf8");
    assert.equal(/\bnode[\s-]22\b/i.test(text), false, `${rel} still references Node 22`);
  }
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

test("bin wrappers and fetchers invoke no Node runtime or deleted JS modules", () => {
  const binDir = join(PLUGIN_ROOT, "bin");
  const scripts = walkFiles(binDir).filter((f) => /\.(?:sh|cmd|ps1)$/i.test(f));
  assert.ok(scripts.length >= 2, `expected >=2 bin scripts, found ${scripts.length}`);
  const violations = [];
  for (const file of scripts) {
    const rel = relative(PLUGIN_ROOT, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    if (/--input-type=module|\bnode_path\b|src\/wsl\/lifecycle\.mjs|scripts\/swarm\.mjs/.test(text)) {
      violations.push(rel);
    }
  }
  assert.deepEqual(violations, []);
});

test("every deleted product JS module maps to an existing Rust owner and is itself absent", () => {
  const manifestPath = join(PLUGIN_ROOT, "tests", "fixtures", "deleted-js-owners.json");
  const owners = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.ok(owners.length >= 200, `expected full deleted-module manifest, got ${owners.length}`);
  for (const { deleted, owner } of owners) {
    assert.notEqual(owner, "rust/src/lib.rs", `vacuous owner for ${deleted}`);
    assert.equal(existsSync(join(PLUGIN_ROOT, deleted)), false, `deleted file still exists: ${deleted}`);
    assert.equal(existsSync(join(PLUGIN_ROOT, owner)), true, `missing Rust owner for ${deleted}: ${owner}`);
  }
});

test("every deleted JS test suite maps to an existing Rust test owner and is itself absent", () => {
  const manifestPath = join(PLUGIN_ROOT, "tests", "fixtures", "deleted-test-owners.json");
  const owners = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.ok(owners.length >= 300, `expected full deleted-test manifest, got ${owners.length}`);
  for (const { deleted, owner } of owners) {
    assert.equal(existsSync(join(PLUGIN_ROOT, deleted)), false, `deleted test still exists: ${deleted}`);
    assert.equal(existsSync(join(PLUGIN_ROOT, owner)), true, `missing Rust test owner for ${deleted}: ${owner}`);
  }
});
