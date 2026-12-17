import "./helpers/isolate-home.mjs";
// Comment hygiene: a comment run stays under ten lines, and a test comment pins the
// invariant it protects rather than citing a review principle number. Those numbers
// resolve to nothing in the repo, so a reader cannot follow them.
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");
const TESTS = import.meta.dirname;
const REVIEW_POINTER = /(?:\(§\d+\)|§\d+\b)/;

function longestCommentRun(text) {
  let run = 0;
  let longest = 0;
  for (const line of text.split(/\r?\n/)) {
    run = /^\s*\/\//.test(line) ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

test("translate.mjs keeps every comment run under ten lines", () => {
  const text = readFileSync(join(SRC, "wsl", "translate.mjs"), "utf8");
  const longest = longestCommentRun(text);
  ok(longest < 10, `longest comment run is ${longest} lines — compress it to its invariant`);
});

test("test comments pin their invariants without citing review principle numbers", () => {
  const comments = (text) => text.split(/\r?\n/).filter((line) => /^\s*\/\//.test(line));
  const cases = [
    ["prune-ownership.test.mjs", "is T^2 reads in one discovery pass"],
    ["tree-record.test.mjs", "A record drop is a commit point like any other"],
    ["wsl-translate.test.mjs", "lose silently, even though the operator configured a 60 s heartbeat where it is live"],
  ];
  for (const [file, invariant] of cases) {
    const lines = comments(readFileSync(join(TESTS, file), "utf8"));
    ok(lines.some((line) => line.includes(invariant)), `${file} must keep the invariant: ${invariant}`);
    const pointers = lines.filter((line) => REVIEW_POINTER.test(line));
    ok(pointers.length === 0, `${file} cites a review principle number: ${pointers.join(" | ")}`);
  }
});
