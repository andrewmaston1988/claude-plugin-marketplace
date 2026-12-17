// The WSL exec suite crossed the 500-line bar once (498 -> 512) because the
// forwarded-wait subject grew in the same file as the exec boundary. This
// keeps the family under the bar by reading the same bar and physical-line
// rule the CI ratchet uses (scripts/check-file-size.mjs), so a future edit
// that pushes a sibling over fails here as well as in the size job.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BAR, lineCount } from "../../../scripts/check-file-size.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("the wsl-exec test files stay at or under the size bar", () => {
  const files = readdirSync(here).filter((name) => /^wsl-exec.*\.test\.mjs$/.test(name));
  for (const name of files) {
    const lines = lineCount(readFileSync(join(here, name), "utf8"));
    ok(lines <= BAR, `${name} is ${lines} lines, over the ${BAR}-line bar -- split it`);
  }
});
