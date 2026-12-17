import "./helpers/isolate-home.mjs";
// One remedy sentence for a run name that holds history under both results roots (or
// both WSL service keys). Every refusing surface imports it, so a wording change (or a
// test asserting a substring) cannot leave the surfaces disagreeing about the way out.
import { test } from "node:test";
import { deepEqual, ok } from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CONFLICT_REMEDY, conflictRemedy } from "../src/worktree.mjs";

const SRC = join(import.meta.dirname, "..", "src");

test("the conflict remedy is written once, and every refusing surface reuses it", () => {
  const carriers = [];
  for (const rel of readdirSync(SRC, { recursive: true })) {
    if (!rel.endsWith(".mjs")) continue;
    const text = readFileSync(join(SRC, rel), "utf8");
    if (text.includes("preserve both histories")) carriers.push(rel.replaceAll("\\", "/"));
  }
  deepEqual(carriers, ["worktree.mjs"], "the remedy sentence lives only in its definition");
  ok(CONFLICT_REMEDY.includes("inspect each run") && CONFLICT_REMEDY.includes("reconcile"));
});

test("the renderer names the real directories, never the placeholder, and escapes them", () => {
  const text = conflictRemedy(["/tmp/out one", "/tmp/out two"]);
  ok(!text.includes("<dir>"), "the placeholder is never printed to an operator");
  ok(text.includes('swarm status "/tmp/out one"') && text.includes('swarm status "/tmp/out two"'), text);

  // A path that could end the quoted argument is escaped for the shell it lands in.
  const quoted = conflictRemedy(['/tmp/a"b$HOME']);
  ok(quoted.includes(process.platform === "win32" ? '""' : '\\"'), quoted);
  if (process.platform !== "win32") ok(quoted.includes("\\$"), quoted);
});
