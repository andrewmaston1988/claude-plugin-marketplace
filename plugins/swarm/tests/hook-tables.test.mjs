// Contract test for the two checked-in hook tables. Parses BOTH tables —
// `hooks/hooks.json` (Claude + Codex) and `hooks.json` (Antigravity) — and
// asserts every registered command entry against the Stage 0 wrapper shape
//
//   "<wrapper>" <event> <posture> <host> <target> [argv…]
//
//   - the wrapper is the quoted bin/swarm-hook.cmd anchored to the table's own
//     root prefix: ${CLAUDE_PLUGIN_ROOT} for Claude/Codex, ./ for Antigravity
//   - the event argument equals the table key the entry sits under
//   - the posture is deny only for leaf-guard, allow for every other guard
//   - the host is claude on the Claude/Codex table, antigravity on the root one
//   - every named target file exists under the plugin root
//   - Antigravity targets go through ./hooks/agy-hook.mjs, which translates the
//     request and the response; its inner target rides in the argv
//
// The trailing mutation tests flip one parsed entry in memory per rule and
// show the same validator rejecting it, so the checks above cannot pass
// vacuously. Table 1 of the Antigravity registry keeps its flat block shape
// for SessionStart/Stop (its original convention), so both shapes are walked.

import { test } from "node:test";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parseHookCommand } from "./helpers/hook-commands.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const WRAPPER_FILE = "bin/swarm-hook.cmd";
const AGY_ADAPTER = "./hooks/agy-hook.mjs";
const LEAF_GUARD = "hooks/leaf-guard.mjs";
const AGY_LEAF_GUARD = "./hooks/leaf-guard.mjs";

export const TABLES = [
  {
    title: "hooks/hooks.json (Claude + Codex)",
    file: "hooks/hooks.json",
    eventsKey: "hooks",
    host: "claude",
    wrapper: "${CLAUDE_PLUGIN_ROOT}/bin/swarm-hook.cmd",
    entryCount: 16,
    adapter: null,
  },
  {
    title: "hooks.json (Antigravity)",
    file: "hooks.json",
    eventsKey: "swarm",
    host: "antigravity",
    wrapper: "./bin/swarm-hook.cmd",
    entryCount: 8,
    adapter: AGY_ADAPTER,
  },
];

export function tableDoc(table) {
  return JSON.parse(readFileSync(resolve(PLUGIN_ROOT, table.file), "utf8"));
}

/** Every command entry of a table, whichever block shape its registry uses. */
export function commandEntries(doc, table) {
  const events = doc[table.eventsKey];
  ok(events && typeof events === "object", `${table.title}: ${table.eventsKey} map is present`);
  const rows = [];
  for (const [event, blocks] of Object.entries(events)) {
    ok(Array.isArray(blocks), `${table.title}: ${event} is an array of blocks`);
    blocks.forEach((block, blockIndex) => {
      const at = `${table.file} ${event}[${blockIndex}]`;
      if (Array.isArray(block.hooks)) {
        block.hooks.forEach((hook, hookIndex) =>
          rows.push({ at: `${at}.hooks[${hookIndex}]`, event, hook }));
      } else if (block.command !== undefined) {
        rows.push({ at, event, hook: block });
      } else {
        ok(false, `${at}: unexpected block shape (neither matcher/hooks nor type/command)`);
      }
    });
  }
  return rows;
}

function assertTargetFile(relativePath, label) {
  const path = resolve(PLUGIN_ROOT, relativePath);
  ok(existsSync(path), `${label}: target ${relativePath} exists under the plugin root`);
  ok(statSync(path).isFile(), `${label}: target ${relativePath} is a file`);
}

/** The one table contract. Throws, labelled with the offending entry, when an
 *  entry violates any rule. */
export function assertTableContract(table, doc) {
  ok(existsSync(resolve(PLUGIN_ROOT, WRAPPER_FILE)), `${table.title}: ${WRAPPER_FILE} is committed`);
  const rows = commandEntries(doc, table);
  equal(rows.length, table.entryCount, `${table.title}: registers ${table.entryCount} command entries`);
  for (const row of rows) {
    const label = `${row.at} — ${row.hook.command}`;
    equal(row.hook.type, "command", `${label}: hook type is command`);
    const parsed = parseHookCommand(row.hook.command);
    ok(parsed, `${label}: parsed as a quoted wrapper plus fixed tokens`);
    equal(parsed.wrapper, table.wrapper, `${label}: invokes the quoted ${table.wrapper}`);
    equal(parsed.event, row.event, `${label}: event argument is ${row.event}`);
    equal(parsed.host, table.host, `${label}: host is ${table.host}`);
    if (table.adapter === null) {
      deepEqual(parsed.argv, [], `${label}: no per-leaf argv`);
    } else {
      equal(parsed.target, AGY_ADAPTER, `${label}: goes through ${AGY_ADAPTER}`);
      equal(parsed.argv.length, 1, `${label}: the adapter carries exactly one inner target`);
    }
    const guard = table.adapter === null ? parsed.target : parsed.argv[0];
    const denied = guard === LEAF_GUARD || guard === AGY_LEAF_GUARD;
    equal(parsed.posture, denied ? "deny" : "allow", `${label}: posture is ${denied ? "deny" : "allow"} (deny only for leaf-guard)`);
    assertTargetFile(parsed.target, label);
    if (table.adapter !== null) assertTargetFile(guard, label);
  }
}

for (const table of TABLES) {
  test(`hook tables: ${table.title} — every entry parses to the wrapper contract`, () => {
    assertTableContract(table, tableDoc(table));
  });
}

/** A deep copy of the table's real doc with exactly one command rewritten. */
export function withOneCommandRewritten(table, find, replace) {
  const doc = structuredClone(tableDoc(table));
  let hits = 0;
  for (const blocks of Object.values(doc[table.eventsKey])) {
    for (const block of blocks) {
      const hooks = Array.isArray(block.hooks) ? block.hooks : [block];
      for (const hook of hooks) {
        if (hook.command !== undefined && find(hook.command)) {
          hook.command = replace(hook.command);
          hits++;
        }
      }
    }
  }
  equal(hits, 1, "each mutation rewrites exactly one entry");
  return doc;
}

export const MUTATIONS = [
  {
    name: "flip the leaf-guard posture from deny to allow",
    table: 0,
    find: (c) => /PreToolUse deny claude hooks\/leaf-guard\.mjs/.test(c),
    replace: (c) => c.replace(" deny ", " allow "),
    rejected: /posture is deny/,
  },
  {
    name: "flip the leaf-guard posture from deny to allow (Antigravity)",
    table: 1,
    find: (c) => /PreToolUse deny antigravity/.test(c),
    replace: (c) => c.replace(" deny ", " allow "),
    rejected: /posture is deny/,
  },
  {
    name: "flip an allow posture into a deny",
    table: 0,
    find: (c) => / UserPromptSubmit allow claude hooks\/prune-nudge\.mjs$/.test(c),
    replace: (c) => c.replace(" allow ", " deny "),
    rejected: /posture is allow/,
  },
  {
    name: "rewrite the event argument",
    table: 0,
    find: (c) => / SessionStart allow claude hooks\/ultraswarm\.mjs$/.test(c),
    replace: (c) => c.replace("SessionStart", "PreToolUse"),
    rejected: /event argument is/,
  },
  {
    name: "say the wrong host",
    table: 0,
    find: (c) => / Stop allow claude hooks\/grade-nudge\.mjs$/.test(c),
    replace: (c) => c.replace(" claude ", " antigravity "),
    rejected: /host is/,
  },
  {
    name: "drop the ${CLAUDE_PLUGIN_ROOT} anchor from the wrapper",
    table: 0,
    find: (c) => / PreToolUse deny claude hooks\/leaf-guard\.mjs$/.test(c),
    replace: (c) => c.replace("${CLAUDE_PLUGIN_ROOT}/bin/", "bin/"),
    rejected: /invokes the quoted/,
  },
  {
    name: "leave the executable unquoted",
    table: 0,
    find: (c) => / PreToolUse deny claude hooks\/leaf-guard\.mjs$/.test(c),
    replace: () => "${CLAUDE_PLUGIN_ROOT}/bin/swarm-hook.cmd PreToolUse deny claude hooks/leaf-guard.mjs",
    rejected: /parsed as a quoted wrapper/,
  },
  {
    name: "name a target file that does not exist",
    table: 0,
    find: (c) => / UserPromptSubmit allow claude hooks\/ultraswarm\.mjs$/.test(c),
    replace: (c) => c.replace("hooks/ultraswarm.mjs", "hooks/not-registered.mjs"),
    rejected: /exists under the plugin root/,
  },
  {
    name: "attach a per-leaf argument",
    table: 0,
    find: (c) => / claude hooks\/dispatch-gate\.mjs$/.test(c),
    replace: (c) => `${c} --drain-first`,
    rejected: /no per-leaf argv/,
  },
  {
    name: "bypass the Antigravity adapter",
    table: 1,
    find: (c) => / antigravity \.\/hooks\/agy-hook\.mjs \.\/hooks\/skill-ack\.mjs$/.test(c),
    replace: (c) => c.replace("./hooks/agy-hook.mjs ", ""),
    rejected: /goes through/,
  },
  {
    name: "drop the ./ root prefix from an Antigravity wrapper",
    table: 1,
    find: (c) => /PreToolUse deny antigravity/.test(c),
    replace: (c) => c.replace("./bin/", "bin/"),
    rejected: /invokes the quoted/,
  },
  {
    name: "point the Antigravity inner target at a missing file",
    table: 1,
    find: (c) => / antigravity \.\/hooks\/agy-hook\.mjs \.\/hooks\/skill-ack\.mjs$/.test(c),
    replace: (c) => c.replace("./hooks/skill-ack.mjs", "./hooks/not-registered.mjs"),
    rejected: /exists under the plugin root/,
  },
];

test("hook tables: mutation proof — every rewritten entry is rejected", () => {
  for (const mutation of MUTATIONS) {
    const table = TABLES[mutation.table];
    const doc = withOneCommandRewritten(table, mutation.find, mutation.replace);
    // One rule per mutant: the rewritten entry must be rejected, and rejected
    // by the rule it attacks — not by an earlier, unrelated assertion.
    throws(() => assertTableContract(table, doc), mutation.rejected, mutation.name);
  }
});
