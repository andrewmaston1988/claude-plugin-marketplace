import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyAntigravityStreamError,
  createAntigravityStreamParser,
  mapAntigravityUsage,
  parseAntigravityStream,
} from "../src/antigravity-stream.mjs";
import { antigravityProvider } from "../src/antigravity.mjs";
import { createRunnerParser } from "../src/stream.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/antigravity/${name}`, import.meta.url), "utf8");

test("antigravity stream parser is registered in createRunnerParser and runner.createParser", () => {
  ok(createRunnerParser("antigravity"));
  ok(typeof antigravityProvider.runner.createParser === "function");
});

test("print.stdout extracts conversation_id, text, per-step usage, and omits numTurns", () => {
  const events = [];
  const parser = createAntigravityStreamParser({ emit: (e) => events.push(e) });
  parser.feed(fixture("print.stdout"));
  parser.end();
  const r = parser.result();
  equal(r.sessionId, "00000000-0000-4000-8000-000000000001");
  equal(r.output, "PONG\n");
  equal(r.terminal, true);
  equal(r.error, undefined);
  equal(r.numTurns, undefined);
  equal(r.counted, true);
  deepEqual(r.usage, { input: 20269, output: 18, cacheRead: 0, cacheCreation: 0 });
  ok(events.some((e) => e.type === "session" && e.sessionId === r.sessionId));
  ok(events.some((e) => e.type === "text" && e.text === "PONG"));
  ok(events.some((e) => e.type === "completed" && e.terminal === true));
});

test("resume.stdout sums only turn-2 DONE step usage and never double-counts cumulative result.usage", () => {
  const parser = antigravityProvider.runner.createParser(() => {}, { task: { resume: "00000000-0000-4000-8000-000000000001" } });
  parser.feed(fixture("resume.stdout"));
  parser.end();
  const r = parser.result();
  equal(r.output, "PING\n");
  equal(r.numTurns, undefined);
  equal(r.counted, true);
  // Turn 2 step_index 4 usage (2269/16/18220), NOT cumulative result.usage (22538/34/18220).
  deepEqual(r.usage, { input: 2269, output: 16, cacheRead: 18220, cacheCreation: 0 });
});

test("result.usage fallback runs only when !resumed and no DONE step usage arrived", () => {
  const noStepStream = [
    JSON.stringify({ event: "init", conversation_id: "c-1", init: { model: "gemini-4-hydrogen-low" } }),
    JSON.stringify({ event: "result", result: { conversation_id: "c-1", status: "SUCCESS", response: "OK", usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 5 } } }),
  ].join("\n") + "\n";

  const fresh = parseAntigravityStream(noStepStream);
  deepEqual(fresh.usage, { input: 100, output: 20, cacheRead: 5, cacheCreation: 0 });

  const resumed = parseAntigravityStream(noStepStream, { resumed: true });
  equal(resumed.usage, null);
});

test("schema.stdout prefers result.structured_output over result.response when non-null", () => {
  const parsed = parseAntigravityStream(fixture("schema.stdout"));
  equal(parsed.sessionId, "00000000-0000-4000-8000-000000000002");
  deepEqual(JSON.parse(parsed.answer), { name: "apple", note: null });

  // Prove structured_output wins even when response text differs.
  const distinct = JSON.stringify({
    event: "result",
    result: {
      conversation_id: "c-struct",
      status: "SUCCESS",
      response: "prose wrapper that is not JSON",
      structured_output: { ok: true, value: null },
      usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 },
    },
  });
  const res = parseAntigravityStream(distinct);
  equal(res.answer, '{"ok":true,"value":null}');
});

test("read-write.stdout emits {kind,label} tool and thinking-only activities and sums all DONE steps", () => {
  const activities = [];
  const parser = createAntigravityStreamParser({
    emit: (e) => { if (e.type === "activity") activities.push(e.activity); },
  });
  parser.feed(fixture("read-write.stdout"));
  parser.end();
  const r = parser.result();
  equal(r.output, "Done: 15cfdd6\n");
  deepEqual(r.usage, {
    input: 17674 + 2474 + 2308,
    output: 266 + 100 + 126,
    cacheRead: 0 + 15625 + 16243,
    cacheCreation: 0,
  });
  ok(activities.every((a) => (a.kind === "tool" || a.kind === "thinking") && typeof a.label === "string" && a.label.length > 0));
  // Step 1 and 4 are thinking-only agent_response steps with no text_delta.
  ok(activities.filter((a) => a.kind === "thinking" && a.label === "thinking").length >= 2);
  ok(activities.some((a) => a.kind === "thinking" && a.label === "responding"));
  ok(activities.some((a) => a.kind === "tool" && a.label === "read_file /repo/a.txt"));
  ok(activities.some((a) => a.kind === "tool" && a.label === "write_file /repo/b.txt"));
  ok(activities.some((a) => a.kind === "tool" && a.label.startsWith("run_command ")));
});

test("unknown-model.stdout classifies as unknown-model with Available models stripped", () => {
  const parser = createAntigravityStreamParser();
  parser.feed(fixture("unknown-model.stdout"));
  parser.end();
  const r = parser.result();
  equal(r.terminal, true);
  equal(r.error?.code, "unknown-model");
  match(r.error?.message, /^invalid model selection/i);
  ok(!r.error.message.includes("Available models"), r.error.message);
  ok(!r.output.includes("Available models"), r.output);

  const simple = parseAntigravityStream(fixture("unknown-model.stdout"));
  equal(simple.answer, "");
  equal(simple.errorCode, "unknown-model");
  ok(!simple.error.includes("Available models"));
});

test("missing terminal result, ERROR status, login error, and empty answer fail cleanly", () => {
  const truncated = parseAntigravityStream(JSON.stringify({ event: "init", conversation_id: "c-trunc" }) + "\n");
  equal(truncated.errorCode, "missing_terminal");
  equal(truncated.answer, "");

  const errored = parseAntigravityStream(JSON.stringify({
    event: "result",
    result: { conversation_id: "c-err", status: "ERROR", error: "internal failure" },
  }));
  equal(errored.errorCode, "antigravity_result_error");
  match(errored.error, /internal failure/);

  const login = classifyAntigravityStreamError("Not authenticated: sign in required");
  equal(login.code, "login");
  match(login.message, /agy/);

  const empty = parseAntigravityStream(JSON.stringify({
    event: "result",
    result: { conversation_id: "c-empty", status: "SUCCESS", response: "   \n" },
  }));
  equal(empty.errorCode, "no_final_message");

  equal(mapAntigravityUsage(null), null);
});
