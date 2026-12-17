import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bangAliasDenial, decide } from "../hooks/leaf-guard.mjs";

const FIXTURE = new URL("./fixtures/bang-alias-cases.json", import.meta.url);
const HOSTS = new Set(["claude", "antigravity"]);
const VERDICTS = new Set(["allow", "deny"]);

function cases() {
  const parsed = JSON.parse(readFileSync(FIXTURE, "utf8"));
  ok(Array.isArray(parsed?.cases), "fixture must carry a cases array");
  return parsed.cases;
}

function rawPayload(row) {
  return JSON.parse(row.stdin);
}

function decodedCommand(row) {
  const payload = rawPayload(row);
  return row.host === "antigravity"
    ? payload?.toolCall?.args?.CommandLine
    : payload?.tool_input?.command;
}

function predicatePayload(row) {
  const payload = rawPayload(row);
  if (row.host !== "antigravity") return payload;
  return { tool_name: "Bash", tool_input: { command: payload?.toolCall?.args?.CommandLine } };
}

function neverCalled() {
  throw new Error("run must not be called");
}

test("fixture rows carry a unique name, host, decoded command, raw JSON stdin and verdict", () => {
  const rows = cases();
  ok(rows.length > 0, "fixture must carry rows");
  const names = new Set();
  for (const row of rows) {
    ok(typeof row.name === "string" && row.name.length > 0, "row name");
    ok(!names.has(row.name), `duplicate row name: ${row.name}`);
    names.add(row.name);
    ok(HOSTS.has(row.host), `${row.name}: host ${row.host}`);
    ok(typeof row.command === "string" && row.command.length > 0, `${row.name}: command`);
    ok(typeof row.stdin === "string", `${row.name}: stdin must be raw JSON text`);
    ok(VERDICTS.has(row.verdict), `${row.name}: verdict ${row.verdict}`);
    equal(decodedCommand(row), row.command, `${row.name}: raw stdin decodes to command`);
  }
});

test("fixture includes every leaf-guard alias case, the escaped-quote stdin, and an Antigravity CommandLine payload", () => {
  const rows = cases();
  const byCommand = new Map();
  for (const row of rows) {
    if (row.host !== "antigravity") byCommand.set(row.command, row.verdict);
  }
  for (const command of [
    "git -c alias.t='!cargo test' t",
    'git -c "alias.t=!echo hi" t',
    "git config alias.t '!x'",
    'git config --global alias.t "!x"',
  ]) {
    equal(byCommand.get(command), "deny", command);
  }
  const escaped = rows.find((row) => row.host !== "antigravity" && row.command === 'git -c "alias.t=!echo hi" t');
  ok(escaped, "escaped-quote command row");
  ok(escaped.stdin.includes('\\"'), "raw stdin must escape the embedded quotes");
  equal(rawPayload(escaped).tool_input.command, escaped.command);

  for (const command of ["git -c core.autocrlf=false status", "git config alias.st status", "echo hi!"]) {
    equal(byCommand.get(command), "allow", command);
  }

  const agy = rows.filter((row) => row.host === "antigravity");
  ok(agy.length > 0, "an Antigravity row");
  for (const row of agy) {
    ok(row.stdin.includes("CommandLine"), `${row.name}: raw payload carries toolCall.args.CommandLine`);
    equal(rawPayload(row).toolCall.args.CommandLine, row.command, row.name);
  }
  ok(agy.some((row) => row.verdict === "deny"), "an Antigravity alias denial");
});

test("leaf-guard predicate classifies every fixture row as its verdict", () => {
  for (const row of cases()) {
    const payload = predicatePayload(row);
    const denial = bangAliasDenial(payload);
    const out = decide({ env: { SWARM_LEAF: "1" }, payload, run: neverCalled });
    if (row.verdict === "deny") {
      equal(denial?.hookSpecificOutput?.permissionDecision, "deny", row.name);
      match(denial.hookSpecificOutput.permissionDecisionReason, /directly/, row.name);
      deepEqual(out, denial, row.name);
    } else {
      equal(denial, null, row.name);
      equal(out, null, row.name);
    }
  }
});
