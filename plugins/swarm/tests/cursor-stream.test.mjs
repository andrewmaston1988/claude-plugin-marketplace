import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createCursorStreamParser, parseCursorStream, mapCursorUsage } from "../src/cursor-stream.mjs";
import { runnerParserFactories } from "../src/stream.mjs";

// Captures from the Cursor CLI.
const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/cursor/${name}.stdout`, import.meta.url)), "utf8");
const lines = (text) => text.split("\n").filter(Boolean);
// The parser's own result(), not parseCursorStream's whole-stdout form (which drops
// shellRefused): refusals are fields classifyExit reads, never an answer replacement.
function parsed(text) {
  const parser = createCursorStreamParser();
  parser.feed(text);
  parser.end();
  return parser.result();
}

const PRINT_SESSION = "00000000-0000-4000-8000-000000000001";

test("the answer is the last assistant event, not the concatenated result text", () => {
  const r = parseCursorStream(fixture("print"));
  equal(r.answer, "APPLE");
  equal(r.error, undefined);
});

test("a tool-using run without the trailing assistant message fails instead of inventing an answer", () => {
  // Drop everything after the read tool completes: the run ends on a tool call.
  const cut = lines(fixture("print"));
  const lastToolDone = cut.findIndex((l) => l.includes('"subtype":"completed"') && l.includes("readToolCall"));
  const r = parseCursorStream(cut.slice(0, lastToolDone + 1).join("\n"));
  ok(r.error, "a run ending on a tool call must carry an error");
  ok(!r.answer, "no answer may be taken from the earlier assistant text");
});

test("a resume keeps the session id and answers from the new turn only", () => {
  const r = parseCursorStream(fixture("resume"));
  equal(r.sessionId, PRINT_SESSION);
  equal(r.answer, "OK");
});

test("a spaced terminal result is accepted", () => {
  const text = fixture("resume").replace('"type":"result"', '"type": "result"');
  const result = parseCursorStream(text);
  equal(result.answer, "OK");
  equal(result.error, undefined);
});

test("the write capture yields its final assistant text", () => {
  const r = parseCursorStream(fixture("write"));
  equal(r.answer, "DONE");
  equal(r.error, undefined);
});

test("a ranged read's assistant answer is returned as the model wrote it", () => {
  const r = parseCursorStream(fixture("range"));
  equal(r.answer, "line 100\nline 101\nline 102\nline 103\nline 104");
});

test("thinking deltas never reach the answer", () => {
  const r = parseCursorStream(fixture("print"));
  ok(!r.answer.includes("probe.txt"), "thinking text leaked into the answer");
});

// Liveness, not content: a leaf reasoning for minutes must still move the dashboard.
test("thinking deltas emit a thinking activity and never carry their text", () => {
  const events = [];
  const parser = createCursorStreamParser({ emit: (event) => events.push(event) });
  parser.feed(fixture("print"));
  parser.end();
  const thinking = events.filter((e) => e.type === "activity" && e.activity?.kind === "thinking");
  ok(thinking.length > 0, "no thinking activity emitted");
  ok(!JSON.stringify(events).includes(" user wants me to"), "thinking text leaked into an event");
});

test("an empty stdout (the unknown-model and untrusted exits) is a runner error with no answer", () => {
  const r = parseCursorStream("");
  ok(r.error, "empty stdout must carry an error");
  ok(!r.answer);
});

test("a terminal result with is_error true is a runner error (no capture yet)", () => {
  const text = lines(fixture("resume")).map((l) => (l.includes('"type":"result"') ? l.replace('"is_error":false', '"is_error":true') : l)).join("\n");
  ok(parseCursorStream(text).error, "is_error:true must surface as an error");
});

test("usage maps to the four buckets and excludes reasoningTokens", () => {
  const r = parseCursorStream(fixture("print"));
  deepEqual(r.usage, { input: 20952, output: 211, cacheCreation: 0, cacheRead: 20608 });
});

test("emits usage before completion", () => {
  const events = [];
  const parser = createCursorStreamParser({ emit: (event) => events.push(event) });
  parser.feed(fixture("print"));
  parser.end();
  const usageIndex = events.findIndex((event) => event.type === "usage");
  const completedIndex = events.findIndex((event) => event.type === "completed");
  ok(usageIndex >= 0 && usageIndex < completedIndex);
  deepEqual(events[usageIndex].usage, { input: 20952, output: 211, cacheCreation: 0, cacheRead: 20608 });
});

test("a result with no usage records no tokens", () => {
  const text = lines(fixture("print")).map((l) => (l.includes('"type":"result"') ? l.replace(/,"usage":\{[^}]*\}/, "") : l)).join("\n");
  const r = parseCursorStream(text);
  equal(r.answer, "APPLE");
  ok(r.usage == null, "missing usage must not produce a token record");
});

test("mapCursorUsage renames Cursor's usage fields and drops reasoningTokens from output", () => {
  deepEqual(
    mapCursorUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 99 }),
    { input: 10, output: 5, cacheCreation: 2, cacheRead: 3 },
  );
});

test("the cursor parser factory is registered with the stream registry", () => {
  ok(runnerParserFactories.has("cursor"), "registerRunnerParser('cursor', ...) must run on import");
});

// A refusal reaches the model as tool-call text and the terminal result still reads
// success. The parser records it beside the answer so classifyExit can fail the leaf
// without discarding what the leaf claimed.
test("a program refused and never accepted is reported with its first command", () => {
  const r = parsed(fixture("refused"));
  deepEqual(r.shellRefused, [
    { program: "cargo", command: "cd <TMP>/repo && cargo build 2>&1" },
    { program: "npm", command: "npm --prefix <TMP>/repo run test:wsl 2>&1" },
  ]);
  equal(r.error, undefined, "a refusal is not a parser error");
  equal(r.terminal, true);
  equal(r.output, "Implemented the server API. The shell refused `cargo` and `npm`, so the build and tests did not run here.");
});

test("a program refused once then accepted is not reported", () => {
  const r = parsed(fixture("refused"));
  ok(!r.shellRefused.some((entry) => entry.program === "git"), "git was retried and ran");
});

test("program identity is the basename and cd is never reported", () => {
  const programs = parsed(fixture("refused")).shellRefused.map((entry) => entry.program);
  deepEqual(programs, ["cargo", "npm"], "the full-path cargo call dedupes onto cargo");
  ok(!programs.some((program) => program.includes("/")), "a full path leaked as a program");
  ok(!programs.includes("cd"), "cd is a builtin prefix, never a refusal");
});

test("a stream with no refusals has no shellRefused field", () => {
  ok(!("shellRefused" in parsed(fixture("print"))), "shellRefused must be absent when nothing was refused");
});
