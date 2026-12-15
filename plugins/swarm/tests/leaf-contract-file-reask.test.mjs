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
import { readResult } from "../src/results.mjs";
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

// `check`, when given, is the task's output check: it answers each run from the checked text.
async function cursorRun(dir, answer, { returns = RETURNS, check } = {}) {
  const cfg = { allowedRoots: [dir], providers: { cursor: { enabled: true, allowedRoots: [dir] } } };
  const resultsDir = join(dir, "run");
  const errors = [];
  const [task] = normalizeTasks([{ id: "leaf", provider: "cursor", model: "grok-4.7-low", prompt: "go. OUTPUT RULE: no files", allowedTools: "Read", returns, ...(check && { check: ["node", "check.mjs", "{output}"] }) }], {
    cwd: dir, resultsDir, cfg, defaultTimeoutMs: 1000, errors, label: (t) => t.id,
    io: { stdout() {}, checkoutToplevel: () => dir, mcpTools: () => [] }, providerRegistry,
  });
  equal(errors.length, 0, errors.join("\n"));
  task.cwd = treeDirFor(resultsDir, task.worktreeName, cfg);
  let leaf = 0;
  const spawn = fakeSpawnFactory((call) => (call.args[0] === "check.mjs"
    ? check(readFileSync(call.args[1], "utf8"))
    : { output: cursorOut(answer(call, leaf++)) }));
  const io = makeIo(spawn, { worktree: fakeWorktree([]) });
  await runPlan({ cwd: dir, resultsDir, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
  return { spawn, tree: task.cwd, result: readResult(resultsDir, "leaf") };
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

const needsThree = (checked) => (checked === "[1,2,3]" ? { exit: 0 } : { exit: 1, output: "needs a 3" });

// The check judged a valid answer and rejected it. A Cursor leaf that fixes the saved file and
// replies in prose must be judged on the file: re-reading the reply alone restored the stale
// answer every turn, and the check failed the same way until its budget ran out.
test("a check re-ask on a Cursor leaf is answered by the edited file, not the prose reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reask-file-"));
  try {
    let prompt;
    const { spawn, result } = await cursorRun(dir, (call, i) => {
      if (i === 0) return "[1,2]";
      prompt = promptOf(call);
      writeFileSync(prompt.match(/saved at: (.+)/)[1].trim(), "[1,2,3]");
      return "The payload is too large to paste; I fixed the file.";
    }, { check: needsThree });
    equal(result.ok, true, result.output);
    equal(result.output, "[1,2,3]");
    equal(spawn.calls.filter((c) => c.args[0] !== "check.mjs").length, 2, "one check re-ask, not a budget of them");
    match(prompt, /editing that file in place/);
    match(prompt, /reply is not read/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The seed the leaf is asked to fix is itself a valid answer, so an untouched file must not
// beat a corrected answer the leaf typed into its reply instead.
test("a check re-ask whose file is untouched takes the leaf's valid retyped reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reask-file-"));
  try {
    const { result } = await cursorRun(dir, (call, i) => (i === 0 ? "[1,2]" : "[1,2,3]"), { check: needsThree });
    equal(result.ok, true, result.output);
    equal(result.output, "[1,2,3]");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const SITES = {
  type: "object", required: ["sites"],
  properties: { sites: { type: "array", items: {
    type: "object", required: ["file", "line", "quote"],
    properties: { file: { type: "string" }, line: { type: "integer" }, quote: { type: "string" } },
  } } },
};
const sites = (quote) => JSON.stringify({ sites: [{ file: "cited.txt", line: 1, quote }] });

// A refuted citation is the other re-ask after a valid submission: it shares the check's
// path, so a Cursor leaf that fixes the file and replies in prose is judged on the file.
test("a citation re-ask on a Cursor leaf is answered by the edited file, not the prose reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reask-file-"));
  try {
    writeFileSync(join(dir, "cited.txt"), "alpha\nbeta\n");
    let prompt;
    const { result } = await cursorRun(dir, (call, i) => {
      if (i === 0) return sites("gamma");
      prompt = promptOf(call);
      writeFileSync(prompt.match(/saved at: (.+)/)[1].trim(), sites("alpha"));
      return "Corrected the quote in the file.";
    }, { returns: SITES });
    equal(result.ok, true, result.output);
    equal(result.citations.refuted, 0, JSON.stringify(result.citations));
    match(prompt, /editing that file in place/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
