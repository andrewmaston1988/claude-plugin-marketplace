import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ANTIGRAVITY_MAX_READ_BYTES,
  ANTIGRAVITY_MAX_READ_LINES,
  antigravityRangeLines,
  parseAntigravityReadCalls,
} from "../src/coverage-antigravity.mjs";
import {
  TRANSCRIPT_RUNNERS,
  computeCoverage,
  coverageErrorLines,
  coverageRetryBlock,
  parseReadCalls,
} from "../src/coverage.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/antigravity/${name}`, import.meta.url), "utf8");

function readEvent({ path, startLine, endLine, output = "4 lines, 20 bytes", state = "DONE", error } = {}) {
  const params = { Path: path, ...(startLine != null && { StartLine: startLine }), ...(endLine != null && { EndLine: endLine }) };
  return JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "c-cov",
      step_index: 2,
      state,
      step_type: "tool",
      tool_name: "read_file",
      tool_info: { name: "read_file", parameters: params, output, ...(error && { error }) },
    },
  });
}

test("TRANSCRIPT_RUNNERS includes antigravity and unparseable transcript fails closed", () => {
  ok(TRANSCRIPT_RUNNERS.has("antigravity"));
  equal(parseReadCalls("not json at all\n", "antigravity"), null);
});

test("ranged read_file credits only StartLine..EndLine even when output reports whole-file line count", () => {
  const content = "line1\nline2\nline3\nline4\n";
  const readFile = () => content;
  const reads = parseReadCalls(fixture("read-write.stdout"), "antigravity", { readFile });
  deepEqual(reads, [{ file: "/repo/a.txt", offset: 2, limit: 2 }]);

  const cov = computeCoverage(["/repo/a.txt"], reads, { runner: "antigravity", readFile });
  equal(cov.status, "incomplete");
  deepEqual(cov.gaps, [{ path: "/repo/a.txt", ranges: [[1, 1], [4, 4]] }]);
});

test("whole-file read_file without StartLine/EndLine covers trailing blank line", () => {
  const content = "a\nb\nc\n\n";
  const readFile = () => content;
  const transcript = readEvent({ path: "/repo/blank.txt", output: "4 lines, 7 bytes" });
  const reads = parseAntigravityReadCalls(transcript, { readFile });
  deepEqual(reads, [{ file: "/repo/blank.txt", offset: 1, limit: 4 }]);

  const cov = computeCoverage(["/repo/blank.txt"], reads, { runner: "antigravity", readFile });
  equal(cov.status, "complete");
});

test("read_file without EndLine is capped at 800 lines", () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
  const readFile = () => lines;
  const transcript = readEvent({ path: "/repo/long.txt", output: "1000 lines, 5000 bytes" });
  const reads = parseAntigravityReadCalls(transcript, { readFile });
  deepEqual(reads, [{ file: "/repo/long.txt", offset: 1, limit: ANTIGRAVITY_MAX_READ_LINES }]);

  const cov = computeCoverage(["/repo/long.txt"], reads, { runner: "antigravity", readFile });
  equal(cov.status, "incomplete");
  deepEqual(cov.gaps, [{ path: "/repo/long.txt", ranges: [[801, 1000]] }]);
});

test("dense file hitting 46,080 UTF-8 bytes under 800 lines leaves the unread tail uncovered", () => {
  // 200 lines * 400 bytes = 80,000 bytes; 46,080 / 400 = 115.2 -> only lines 1..115 fit.
  const line = "x".repeat(399) + "\n";
  equal(Buffer.byteLength(line, "utf8"), 400);
  const content = line.repeat(200);
  const readFile = () => content;
  const transcript = readEvent({ path: "/repo/dense.txt", output: "200 lines, 80000 bytes" });
  const reads = parseAntigravityReadCalls(transcript, { readFile });
  deepEqual(reads, [{ file: "/repo/dense.txt", offset: 1, limit: 115 }]);

  const cov = computeCoverage(["/repo/dense.txt"], reads, { runner: "antigravity", readFile });
  equal(cov.status, "incomplete");
  deepEqual(cov.gaps, [{ path: "/repo/dense.txt", ranges: [[116, 200]] }]);
});

test("ACTIVE or errored read_file calls credit nothing", () => {
  const transcript = [
    readEvent({ path: "/repo/a.txt", state: "ACTIVE" }),
    readEvent({ path: "/repo/a.txt", state: "DONE", error: "permission denied" }),
  ].join("\n");
  deepEqual(parseAntigravityReadCalls(transcript, { readFile: () => "a\nb\n" }), []);
});

test("antigravityRangeLines, coverageErrorLines, and coverageRetryBlock emit 800-line and <=46,080-byte read_file pages", () => {
  const longLines = antigravityRangeLines("/repo/big.mjs", 1, 1200, { readFile: () => "a\n".repeat(1200) });
  deepEqual(longLines, [
    '/repo/big.mjs lines 1-800: read_file Path "/repo/big.mjs" StartLine 1 EndLine 800',
    '/repo/big.mjs lines 801-1200: read_file Path "/repo/big.mjs" StartLine 801 EndLine 1200',
  ]);

  // Dense file: 200 lines * 400 bytes -> 1..115 (46,000B) and 116..200 (34,000B).
  const dense = ("x".repeat(399) + "\n").repeat(200);
  const denseLines = coverageErrorLines([{ path: "/repo/dense.txt", ranges: [[1, 200]] }], {
    runner: "antigravity",
    readFile: () => dense,
  });
  deepEqual(denseLines, [
    '/repo/dense.txt lines 1-115: read_file Path "/repo/dense.txt" StartLine 1 EndLine 115',
    '/repo/dense.txt lines 116-200: read_file Path "/repo/dense.txt" StartLine 116 EndLine 200',
  ]);
  ok(115 * 400 <= ANTIGRAVITY_MAX_READ_BYTES);

  const retry = coverageRetryBlock([{ path: "/repo/dense.txt", ranges: [[116, 200]] }], {
    runner: "antigravity",
    readFile: () => dense,
  });
  match(retry, /Call read_file.*Path, StartLine and EndLine/);
  match(retry, /StartLine 116 EndLine 200/);
});
