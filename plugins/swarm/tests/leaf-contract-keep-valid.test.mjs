// A valid submission is never lost to a later prose reply. In run
// review-swarm-wsl-service-66b2665-9516680-1, walk-2 submitted valid JSON, then
// answered the citation re-ask with a question, and that prose replaced the answer.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initResultsDir } from "../src/results.mjs";
import { enforceLeafContract } from "../src/scheduler/leaf-contract.mjs";
import { runTask } from "../src/scheduler/run-task.mjs";
import { fakeSpawnFactory, makeIo, sentPrompt } from "./helpers/fake-io.mjs";
import { CFG, streamOut, task } from "./helpers/scheduler-fixtures.mjs";

const SITE = {
  type: "object", required: ["file", "line", "quote"],
  properties: { file: { type: "string" }, line: { type: "integer" }, quote: { type: "string" } },
};
const SITES = { type: "object", required: ["sites"], properties: { sites: { type: "array", items: SITE } } };
const PROSE = "I can't tell which you want — reply 1 or 2.";

async function contract(t, { output, check, replies = [PROSE] }) {
  const dir = mkdtempSync(join(tmpdir(), "keep-valid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.txt"), "alpha\n");
  const resultsDir = join(dir, "run");
  initResultsDir(resultsDir);
  const leaf = task("leaf", { cwd: dir, originalCwd: dir, returns: SITES, ...(check && { check: ["node", "check.mjs", "{output}"] }) });
  let n = 0;
  const spawn = fakeSpawnFactory((call) => {
    if (call.cmd === "node") return check();
    return { output: streamOut(replies[Math.min(n++, replies.length - 1)], "session-1") };
  });
  const io = makeIo(spawn, { env: { ...process.env, SWARM_HOME: dir } });
  const cfg = { ...CFG, claudePath: process.execPath };
  const initial = { ok: true, durationMs: 0, sessionId: "session-1", output: JSON.stringify(output), runner: "claude" };
  const result = await enforceLeafContract(leaf, initial, dir, resultsDir, cfg, io, {}, { resultsDir }, runTask);
  return { result, reasks: spawn.calls.filter((c) => c.cmd !== "node").map(sentPrompt) };
}

test("a valid submission with a refuted citation survives a prose reply to the citation re-ask", async (t) => {
  const { result, reasks } = await contract(t, { output: { sites: [{ file: "a.txt", line: 1, quote: "nope" }] } });
  equal(result.ok, true, result.output);
  equal(JSON.parse(result.output).sites.length, 1);
  equal(result.citationRefuted?.length, 1, "the kept submission still carries its refuted citation");
  equal(reasks.length, 1);
  match(reasks[0], /previous submission was received/);
  match(reasks[0], /1 refuted citation/);
  match(reasks[0], /saved at: \S+leaf\.json/);
});

test("a check-rejected submission followed by prose stays failed", async (t) => {
  const { result, reasks } = await contract(t, {
    output: { sites: [{ file: "a.txt", line: 1, quote: "alpha" }] },
    check: () => ({ exit: 1, output: "wrong answer" }),
  });
  equal(result.ok, false, "an unchecked answer must not be recorded ok");
  ok(result.checkFailed);
  match(reasks[0], /previous submission was received/);
  match(reasks[0], /output check/);
});

test("a later valid submission still replaces the earlier one", async (t) => {
  const better = { sites: [{ file: "a.txt", line: 1, quote: "alpha" }] };
  const { result } = await contract(t, { output: { sites: [{ file: "a.txt", line: 1, quote: "nope" }] }, replies: [JSON.stringify(better)] });
  equal(result.ok, true, result.output);
  equal(JSON.parse(result.output).sites[0].quote.startsWith("alpha"), true);
});
