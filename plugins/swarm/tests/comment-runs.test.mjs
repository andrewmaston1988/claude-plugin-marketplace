import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// One scanner and one file list: a comment block states a constraint the code cannot, so a
// walkthrough that reaches six lines belongs in the plan instead.
const FILES = [
  "../bin/swarm-hook.cmd",
  "../bin/fetch-binary.cmd",
  "../src/config-home.mjs",
  "../tests/fetch-lib-ps1.test.mjs",
  "../tests/swarm-hook-cmd-key.test.mjs",
];
const COMMENT = /^\s*(?:\/\/|#|::|rem\b)/i;
const MAX_RUN = 5;

test("no comment block in the five fetch/wrapper files exceeds five consecutive lines", () => {
  for (const name of FILES) {
    const lines = readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8").split(/\r?\n/);
    let run = 0;
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      if (COMMENT.test(lines[i])) { if (!run) start = i + 1; run += 1; continue; }
      ok(run <= MAX_RUN, `${name}:${start} has ${run} consecutive comment lines (limit ${MAX_RUN})`);
      run = 0;
    }
    ok(run <= MAX_RUN, `${name}:${start} has ${run} consecutive comment lines (limit ${MAX_RUN})`);
  }
});
