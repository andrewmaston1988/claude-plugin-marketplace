// The `reclaimDirs` config key: the shipped build-dir default, the empty list that
// turns reclaim off, and every malformed shape refused by name with a correct example.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok, throws } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig, initConfig, setConfigValue } from "../src/config.mjs";

// The teaching example every refusal must carry, so one validate round-trip reaches
// green. Pinned here rather than derived, because a drift in either copy is the defect.
const EXAMPLE = '"reclaimDirs": ["target", "node_modules"]';

function tmp() {
  return mkdtempSync(join(tmpdir(), "swarm-cfg-reclaim-"));
}

test("the shipped config.default.json reclaims target and node_modules", () => {
  const shipped = JSON.parse(readFileSync(fileURLToPath(new URL("../config.default.json", import.meta.url)), "utf8"));
  deepEqual(shipped.reclaimDirs, ["target", "node_modules"],
    "a fresh install must arrive with the two build dirs both disk incidents were made of; [] is the documented off switch");
});

test("a config without reclaimDirs loads the shipped default", () => {
  const dir = tmp();
  try {
    const path = join(dir, "config.json");
    writeFileSync(path, "{}");
    deepEqual(loadConfig(path).reclaimDirs, ["target", "node_modules"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("config init materialises reclaimDirs so the key is visible in the operator's own file", () => {
  const dir = tmp();
  try {
    const path = join(dir, "config.json");
    const r = initConfig(path);
    ok(r.added.includes("reclaimDirs"), "an operator can only learn a key from the file init writes");
    deepEqual(JSON.parse(readFileSync(path, "utf8")).reclaimDirs, ["target", "node_modules"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reclaimDirs: [] is accepted — the documented off switch", () => {
  const dir = tmp();
  try {
    const path = join(dir, "config.json");
    const r = setConfigValue("reclaimDirs", [], path);
    equal(r.changed, true);
    deepEqual(loadConfig(path).reclaimDirs, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a custom list of bare names is accepted and read back", () => {
  const dir = tmp();
  try {
    const path = join(dir, "config.json");
    setConfigValue("reclaimDirs", ["target", "dist", ".next"], path);
    deepEqual(loadConfig(path).reclaimDirs, ["target", "dist", ".next"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every malformed reclaimDirs value is refused by name with a correct example", () => {
  const dir = tmp();
  try {
    const path = join(dir, "config.json");
    const cases = [
      ["a string, not an array", "target"],
      ["a path", ["a/b"]],
      ["a Windows path", ["a\\b"]],
      ["an empty name", [""]],
      ["the tree root itself", ["."]],
      ["the parent dir", [".."]],
      ["the git dir", [".git"]],
    ];
    for (const [label, value] of cases) {
      throws(() => setConfigValue("reclaimDirs", value, path), (e) => {
        ok(e.message.includes("reclaimDirs"), `${label}: the error must name the key — ${e.message}`);
        ok(e.message.includes(EXAMPLE), `${label}: the error must show a correct example — ${e.message}`);
        return true;
      });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
