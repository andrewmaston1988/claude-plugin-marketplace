// A runner with no native schema flag (Cursor) is re-asked by file: its output is
// saved in its own tree, the re-ask names that file and the parser's own error, and
// the answer is re-read from the file. Bound runners keep their native schema flag.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorProviderAdapter } from "../src/cursor.mjs";
import { createDefaultProviderRegistry } from "../src/providers.mjs";
import { normalizeTasks } from "../src/manifest-normalize.mjs";
import { createDispatchRegistry } from "../src/dispatch.mjs";
import { treeDirFor } from "../src/worktree.mjs";
import { runPlan } from "../src/scheduler.mjs";
import { fakeSpawnFactory, makeIo } from "./helpers/fake-io.mjs";
import { fakeWorktree } from "./helpers/scheduler-fixtures.mjs";

const adapter = createCursorProviderAdapter({ executable: { node: "node", script: "agent.js" } });
const providerRegistry = createDefaultProviderRegistry({ additionalProviders: [adapter] });
const { runnerRegistry } = createDispatchRegistry({ providerRegistry });
const RESUME = readFileSync(new URL("./fixtures/cursor/resume.stdout", import.meta.url), "utf8");
// A Cursor turn whose answer is `text`.
const cursorOut = (text) => RESUME.replace('"text":"OK"', `"text":${JSON.stringify(text)}`).replace('"result":"OK"', `"result":${JSON.stringify(text)}`);
const RETURNS = { type: "array", items: { type: "integer" } };
const promptOf = (call) => call.args[call.args.indexOf("-p") + 1];
const savedAt = (prompt) => prompt.match(/saved, exactly as you submitted it, at: (.+)/)?.[1]?.trim();

async function cursorRun(dir, answer) {
  const cfg = { allowedRoots: [dir], providers: { cursor: { enabled: true, allowedRoots: [dir] } } };
  const resultsDir = join(dir, "run");
  const errors = [];
  const [task] = normalizeTasks([{ id: "leaf", provider: "cursor", model: "grok-4.7-low", prompt: "go. OUTPUT RULE: no files", allowedTools: "Read", returns: RETURNS }], {
    cwd: dir, resultsDir, cfg, defaultTimeoutMs: 1000, errors, label: (t) => t.id,
    io: { stdout() {}, checkoutToplevel: () => dir, mcpTools: () => [] }, providerRegistry,
  });
  equal(errors.length, 0, errors.join("\n"));
  task.cwd = treeDirFor(resultsDir, task.worktreeName, cfg);
  const spawn = fakeSpawnFactory((call, index) => ({ output: cursorOut(answer(call, index)) }));
  const io = makeIo(spawn, { worktree: fakeWorktree([]) });
  await runPlan({ cwd: dir, resultsDir, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
  return { spawn, tree: task.cwd, result: JSON.parse(readFileSync(join(resultsDir, "results", "leaf.json"), "utf8")) };
}

test("a Cursor leaf's malformed JSON is saved in its tree and the re-ask names the file and the parse position", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reask-file-"));
  try {
    const { spawn, tree } = await cursorRun(dir, (call, i) => {
      if (i === 0) return "[1,2";
      writeFileSync(savedAt(promptOf(call)), "[1,2]");
      return "fixed";
    });
    const prompt = promptOf(spawn.calls[1]);
    const path = savedAt(prompt);
    ok(path?.startsWith(tree), `re-ask file ${path} is inside the leaf tree ${tree}`);
    match(prompt, /at position 4 \(line 1 column 5\)/);
    match(prompt, /may write this one file/);
    match(prompt, /[Dd]o not commit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the answer is re-read from the edited file, not the reply text, and the file is gone afterwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reask-file-"));
  try {
    let path;
    const { result } = await cursorRun(dir, (call, i) => {
      if (i === 0) return "Here it is: [1,2]";
      path = savedAt(promptOf(call));
      equal(readFileSync(path, "utf8"), "Here it is: [1,2]", "the file holds the output exactly as submitted");
      writeFileSync(path, "[1,2]");
      return "I fixed the file.";
    });
    equal(result.ok, true, result.output);
    equal(result.output, "[1,2]");
    equal(existsSync(path), false, "the re-ask file is removed before collect");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
