// Cursor leaves read with `readToolCall`, not the Read tool or a shell. These pins
// cover what mustRead credits from that event, and the re-ask wording the leaf gets.
// Lines are built in the shape of tests/fixtures/cursor/ (see its README).
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseReadCalls, computeCoverage, coverageErrorLines, coverageRetryBlock } from "../src/coverage.mjs";

const FIXTURES = fileURLToPath(new URL("./fixtures/cursor/", import.meta.url));
const SID = "00000000-0000-4000-8000-000000000001";
const assistant = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] }, session_id: SID });

// One readToolCall event. `success` is the result.success body; omit it for a started-only event.
function readEvent(subtype, path, args, success) {
  const readToolCall = { args: { path, ...args } };
  if (success) readToolCall.result = { success };
  return JSON.stringify({ type: "tool_call", subtype, call_id: "call-1", tool_call: { readToolCall }, session_id: SID });
}
const okBody = (content, { totalLines, exceededLimit = false, startLine = 1, endLine }) => ({
  content, isEmpty: false, exceededLimit, totalLines, fileSize: Buffer.byteLength(content), path: "", readRange: { startLine, endLine },
});
const transcript = (...events) => [...events, assistant].join("\n");

function tmp() { return mkdtempSync(join(tmpdir(), "swarm-cursor-cov-")); }
const numbered = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

// ── mustRead counts lines inside readToolCall.content ──────────────────────────

test("cursor: a whole-file read whose content is the full file covers every line", () => {
  const dir = tmp();
  try {
    const F = join(dir, "f.txt");
    writeFileSync(F, "a\nb\nc\n");
    const text = transcript(readEvent("completed", F, {}, okBody("a\nb\nc\n", { totalLines: 3, endLine: 3 })));
    const reads = parseReadCalls(text, "cursor", { cwd: dir });
    deepEqual(reads, [{ file: F, offset: 1, limit: 3 }]);
    equal(computeCoverage([F], reads, { cwd: dir }).status, "complete");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cursor: a ranged read credits its readRange only, so the rest of the file is still missed", () => {
  // Naive line-counting of content from line 1 would credit 1-5 and report 6-300 missed.
  const dir = tmp();
  try {
    const F = join(dir, "big.txt");
    writeFileSync(F, numbered(300) + "\n");
    const body = okBody("line 100\nline 101\nline 102\nline 103\nline 104", { totalLines: 301, startLine: 100, endLine: 104 });
    const text = transcript(readEvent("completed", F, { offset: 100, limit: 5 }, body));
    const reads = parseReadCalls(text, "cursor", { cwd: dir });
    deepEqual(reads, [{ file: F, offset: 100, limit: 5 }]);
    const cov = computeCoverage([F], reads, { cwd: dir });
    equal(cov.status, "incomplete");
    deepEqual(cov.gaps, [{ path: F, ranges: [[1, 99], [105, 300]] }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cursor: a read ending on a blank line or reading a single blank line credits its full readRange", () => {
  const dir = tmp();
  try {
    const F = join(dir, "blanks.txt");
    writeFileSync(F, "a\nb\n\nc\n"); // 4 lines; line 3 is blank
    // Chunk 1..3 ends on blank line 3 -> Cursor content is "a\nb\n" (countLines=2, readRange 1..3)
    const body1 = okBody("a\nb\n", { totalLines: 5, startLine: 1, endLine: 3 });
    // Single-line read of blank line 3 -> Cursor content is "" (countLines=0, readRange 3..3)
    const body2 = okBody("", { totalLines: 5, startLine: 3, endLine: 3 });
    const body3 = okBody("c", { totalLines: 5, startLine: 4, endLine: 4 });
    const r1 = parseReadCalls(transcript(readEvent("completed", F, { offset: 1, limit: 3 }, body1)), "cursor", { cwd: dir });
    deepEqual(r1, [{ file: F, offset: 1, limit: 3 }]);
    const r2 = parseReadCalls(transcript(readEvent("completed", F, { offset: 3, limit: 1 }, body2)), "cursor", { cwd: dir });
    deepEqual(r2, [{ file: F, offset: 3, limit: 1 }]);
    const all = parseReadCalls(transcript(
      readEvent("completed", F, { offset: 1, limit: 3 }, body1),
      readEvent("completed", F, { offset: 4, limit: 1 }, body3),
    ), "cursor", { cwd: dir });
    equal(computeCoverage([F], all, { cwd: dir }).status, "complete");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cursor: exceededLimit makes content the prefix the model saw; the uncovered tail is a shortfall", () => {
  // totalLines is the whole file (2500); only the 2000 lines inside content were seen.
  const dir = tmp();
  try {
    const F = join(dir, "long.txt");
    writeFileSync(F, numbered(2500) + "\n");
    const body = okBody(numbered(2000), { totalLines: 2500, exceededLimit: true, endLine: 2000 });
    const text = transcript(readEvent("completed", F, {}, body));
    const reads = parseReadCalls(text, "cursor", { cwd: dir });
    const cov = computeCoverage([F], reads, { cwd: dir });
    equal(cov.status, "incomplete");
    deepEqual(cov.gaps, [{ path: F, ranges: [[2001, 2500]] }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cursor: a started-only readToolCall (no completed result) credits nothing", () => {
  const dir = tmp();
  try {
    const F = join(dir, "f.txt");
    writeFileSync(F, "a\nb\nc\n");
    const text = transcript(readEvent("started", F, {}));
    const cov = computeCoverage([F], parseReadCalls(text, "cursor", { cwd: dir }), { cwd: dir });
    equal(cov.status, "incomplete");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cursor: the captured print and range streams parse to their real reads", () => {
  // print: whole-file read of a one-line file; range: offset 100, limit 5 (readRange 100..104).
  const print = readFileSync(join(FIXTURES, "print.stdout"), "utf8");
  deepEqual(parseReadCalls(print, "cursor"), [{ file: "<TMP>\\repo\\probe.txt", offset: 1, limit: 1 }]);
  const range = readFileSync(join(FIXTURES, "range.stdout"), "utf8");
  deepEqual(parseReadCalls(range, "cursor"), [{ file: "<TMP>\\repo\\big.txt", offset: 100, limit: 5 }]);
});

// ── the re-ask names Cursor's reader, in the form the re-capture accepts ─────────

const gaps = [{ path: "/repo/big.txt", ranges: [[1, 99], [105, 300]] }];

test("cursor: the re-ask names the read tool and never a shell command", () => {
  const block = coverageRetryBlock(gaps, { runner: "cursor" });
  ok(/read tool/i.test(block), block);
  ok(!/shell|command/i.test(block), block);
});

test("cursor: each uncovered range is a 1-based `Read offset N limit M` line, as the capture accepted", () => {
  deepEqual(coverageErrorLines(gaps, { runner: "cursor" }), [
    "/repo/big.txt lines 1-99: Read offset 1 limit 99",
    "/repo/big.txt lines 105-300: Read offset 105 limit 196",
  ]);
});

test("cursor: a range over 2000 lines splits into consecutive 2000-line reads", () => {
  deepEqual(coverageErrorLines([{ path: "/repo/long.txt", ranges: [[1, 2500]] }], { runner: "cursor" }), [
    "/repo/long.txt lines 1-2000: Read offset 1 limit 2000",
    "/repo/long.txt lines 2001-2500: Read offset 2001 limit 500",
  ]);
});
