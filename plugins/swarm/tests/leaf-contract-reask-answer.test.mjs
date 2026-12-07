// Every schema re-ask names the leaf's last answer on disk, so a leaf whose session
// compacted away its own answer can read it back instead of refusing in prose.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { doesNotMatch, equal, match, ok } from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { initResultsDir } from "../src/results.mjs";
import { enforceLeafContract } from "../src/scheduler/leaf-contract.mjs";
import { runTask } from "../src/scheduler/run-task.mjs";
import { fakeSpawnFactory, makeIo, sentPrompt } from "./helpers/fake-io.mjs";
import { CFG, streamOut, task, tmp } from "./helpers/scheduler-fixtures.mjs";

const RETURNS = { type: "array", items: { type: "object", required: ["findings"], properties: { findings: { type: "array", items: { type: "string" } } } } };
const savedAt = (prompt) => prompt.match(/Your last answer is saved at: (.+)/)?.[1]?.trim();

function codexOutput(text) {
  return [
    { type: "thread.started", thread_id: "session-1" },
    { type: "item.completed", item: { id: "msg", type: "agent_message", text } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n";
}

// `replies[i]` answers re-ask i; each spawn records the saved file's content as sent.
async function contract(t, { runner, output, replies }) {
  const dir = tmp();
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const resultsDir = join(dir, "run");
  initResultsDir(resultsDir);
  const codex = runner === "codex";
  const leaf = task("leaf", { cwd: dir, returns: RETURNS, ...(codex && { provider: "codex", model: "gpt-5-codex" }) });
  const cfg = codex
    ? { ...CFG, providers: { codex: { enabled: true, path: process.execPath, allowedRoots: [dir] } } }
    : { ...CFG, claudePath: process.execPath };
  const seen = [];
  let n = 0;
  const spawn = fakeSpawnFactory((call) => {
    const prompt = sentPrompt(call);
    const path = savedAt(prompt);
    seen.push({ prompt, path, saved: path && readFileSync(path, "utf8") });
    const reply = replies[Math.min(n++, replies.length - 1)];
    return { output: codex ? codexOutput(reply) : streamOut(reply, "session-1") };
  });
  const io = makeIo(spawn, { env: { ...process.env, SWARM_HOME: dir } });
  const initial = { ok: true, durationMs: 0, sessionId: "session-1", output, runner };
  const result = await enforceLeafContract(leaf, initial, dir, resultsDir, cfg, io, {}, { resultsDir }, runTask);
  return { result, seen };
}

test("a bound Claude schema re-ask names the saved answer, read-only", async (t) => {
  const { result, seen } = await contract(t, { runner: "claude", output: "[{}]", replies: ['[{"findings":[]}]'] });
  equal(result.ok, true, result.output);
  ok(seen[0].path, "the re-ask must name the saved answer");
  equal(seen[0].saved, "[{}]");
  match(seen[0].prompt, /output\[0\]: missing required field 'findings'/);
  doesNotMatch(seen[0].prompt, /editing that file/);
});

test("a tree-less Codex schema re-ask names the saved answer beside the inline schema", async (t) => {
  const { result, seen } = await contract(t, { runner: "codex", output: "[{}]", replies: ['[{"findings":[]}]'] });
  equal(result.ok, true, result.output);
  equal(seen[0].saved, "[{}]");
  match(seen[0].prompt, /The required schema is:/);
  doesNotMatch(seen[0].prompt, /editing that file/);
});

test("a prose refusal never replaces the saved answer", async (t) => {
  const { result, seen } = await contract(t, {
    runner: "claude", output: "[{}]", replies: ["I don't have the earlier payload to correct against.", '[{"findings":[]}]'],
  });
  equal(result.ok, true, result.output);
  equal(seen.length, 2);
  equal(seen[1].saved, "[{}]", "the second re-ask still holds the last JSON answer, not the prose");
});
