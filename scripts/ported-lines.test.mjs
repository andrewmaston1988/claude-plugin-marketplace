import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { countRustProdLines, formatReport, measureRepo } from "./ported-lines.mjs";

function write(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("countRustProdLines excludes #[cfg(test)] mod blocks and items", () => {
  const src = [
    "pub fn a() -> i32 {",
    "    1",
    "}",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "    #[test]",
    "    fn it_works() {",
    "        assert_eq!(a(), 1);",
    "    }",
    "}",
    "",
    "pub fn b() -> i32 { 2 }",
  ].join("\n");
  assert.equal(countRustProdLines(src), 6);
});

test("measureRepo counts rust/src prod lines and src/ + hooks/ JS lines, ignoring rust/tests/", () => {
  const root = mkdtempSync(join(tmpdir(), "ported-lines-"));
  try {
    write(root, "plugins/swarm/rust/src/main.rs", "fn main() {}\n#[cfg(test)]\nmod tests {\n  fn t() {}\n}\n");
    write(root, "plugins/swarm/rust/tests/integration.rs", "fn should_be_ignored() {}\n".repeat(20));
    write(root, "plugins/swarm/src/a.mjs", "export const x = 1;\nexport const y = 2;");
    write(root, "plugins/swarm/hooks/h.mjs", "console.log(1);");

    const m = measureRepo(root, { commit: "deadbeef", jsSrcLines: 8, jsHooksLines: 2, jsTotalLines: 10 });
    assert.equal(m.rustFiles, 1);
    assert.equal(m.rustProdLines, 2); // "fn main() {}" + trailing empty line after closing brace
    assert.equal(m.jsSrcFiles, 1);
    assert.equal(m.jsSrcLines, 2);
    assert.equal(m.jsHookFiles, 1);
    assert.equal(m.jsHooksLines, 1);
    assert.equal(m.jsRemainingLines, 3);
    assert.equal(m.jsRetiredLines, 7);
    assert.equal(m.rustToBaselinePct, 20);
    assert.equal(m.retiredPct, 70);

    const report = formatReport(m);
    assert.match(report, /deadbeef/);
    assert.match(report, /2 lines/);
    assert.match(report, /3 lines/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
