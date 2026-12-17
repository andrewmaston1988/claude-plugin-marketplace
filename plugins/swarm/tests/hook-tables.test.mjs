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
//   - the matcher (including "no matcher key") is pinned per event + target
//     pair, so a repoint cannot silently narrow or widen host-side scoping
//   - every named target is a plugin-root-relative hooks/ script (no embedded
//     leaf path) and the named file exists under the plugin root
//   - Antigravity targets go through ./hooks/agy-hook.mjs, which translates the
//     request and the response; its inner target rides in the argv
//
// The trailing mutation tests flip one parsed entry in memory per rule and
// show the same validator rejecting it, so the checks above cannot pass
// vacuously. Table 1 of the Antigravity registry keeps its flat block shape
// for SessionStart/Stop (its original convention), so both shapes are walked.

import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, resolve } from "node:path";
import { parseHookCommand } from "./helpers/hook-commands.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const NATIVE_TARGETS = new Set(
  JSON.parse(readFileSync(new URL("./fixtures/native-hook-targets.json", import.meta.url), "utf8")),
);
const WRAPPER_FILE = "bin/swarm-hook.cmd";
const AGY_ADAPTER = "./hooks/agy-hook.mjs";
const LEAF_GUARD = "hooks/leaf-guard.mjs";
const AGY_LEAF_GUARD = "./hooks/leaf-guard.mjs";
// A registered target is a plugin-root-relative path into hooks/, never a leaf
// path, an absolute path or a per-leaf argument.
const HOOK_TARGET_RE = /^(?:\.\/)?hooks\/[\w.-]+\.mjs$/;

export const TABLES = [
  {
    title: "hooks/hooks.json (Claude + Codex)",
    file: "hooks/hooks.json",
    eventsKey: "hooks",
    host: "claude",
    wrapper: "${CLAUDE_PLUGIN_ROOT}/bin/swarm-hook.cmd",
    entryCount: 16,
    adapter: null,
    // matcher pinned per "<event>|<target>" pair; undefined = no matcher key.
    matchers: {
      "SessionStart|hooks/ultraswarm.mjs": "startup|clear|compact",
      "UserPromptSubmit|hooks/ultraswarm.mjs": undefined,
      "UserPromptSubmit|hooks/grade-nudge.mjs": undefined,
      "UserPromptSubmit|hooks/prune-nudge.mjs": undefined,
      "PreToolUse|hooks/leaf-guard.mjs": undefined,
      "PreToolUse|hooks/workflow-nudge.mjs": "Workflow",
      "PreToolUse|hooks/leaf-write-guard.mjs": "apply_patch",
      "PreToolUse|hooks/agent-nudge.mjs": "Agent",
      "PreToolUse|hooks/dispatch-gate.mjs": "Bash",
      "PreToolUse|hooks/foreground-guard.mjs": "Bash",
      "PreToolUse|hooks/output-guard.mjs": "Bash|PowerShell",
      "PostToolUse|hooks/skill-ack.mjs": "Skill|Bash",
      "PostToolUse|hooks/port-nudge.mjs": "Bash|PowerShell",
      "PostToolUseFailure|hooks/port-nudge.mjs": "Bash|PowerShell",
      "Stop|hooks/grade-nudge.mjs": undefined,
      "Stop|hooks/prune-nudge.mjs": undefined,
    },
  },
  {
    title: "hooks.json (Antigravity)",
    file: "hooks.json",
    eventsKey: "swarm",
    host: "antigravity",
    wrapper: "./bin/swarm-hook.cmd",
    entryCount: 8,
    adapter: AGY_ADAPTER,
    matchers: {
      "PostToolUse|./hooks/skill-ack.mjs": "read_file|run_command",
      "PreToolUse|./hooks/leaf-guard.mjs": "",
      "PreToolUse|./hooks/dispatch-gate.mjs": "run_command",
      "PreToolUse|./hooks/foreground-guard.mjs": "run_command",
      "PreToolUse|./hooks/output-guard.mjs": "run_command",
      "SessionStart|./hooks/ultraswarm.mjs": undefined,
      "Stop|./hooks/grade-nudge.mjs": undefined,
      "Stop|./hooks/prune-nudge.mjs": undefined,
    },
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
          rows.push({ at: `${at}.hooks[${hookIndex}]`, event, matcher: block.matcher, hook }));
      } else if (block.command !== undefined) {
        rows.push({ at, event, matcher: block.matcher, hook: block });
      } else {
        ok(false, `${at}: unexpected block shape (neither matcher/hooks nor type/command)`);
      }
    });
  }
  return rows;
}

function assertNativeTarget(relativePath, label) {
  const name = basename(relativePath);
  ok(NATIVE_TARGETS.has(name), `${label}: target ${relativePath} is a registered native hook`);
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
    for (const target of table.adapter === null ? [guard] : [parsed.target, guard]) {
      ok(HOOK_TARGET_RE.test(target), `${label}: target ${target} is a plugin-root-relative hooks script (no embedded leaf path)`);
    }
    assertNativeTarget(parsed.target, label);
    if (table.adapter !== null) assertNativeTarget(guard, label);
    // Pinned last, once the entry's own path facts hold: a retargeted entry
    // fails on its target first, and an unregistered target has no pin to
    // hide its error behind.
    const matcherKey = `${row.event}|${guard}`;
    ok(Object.hasOwn(table.matchers, matcherKey), `${row.at}: no pinned matcher for the pair ${matcherKey}`);
    equal(row.matcher, table.matchers[matcherKey], `${label}: matcher is ${table.matchers[matcherKey] === undefined ? "none" : JSON.stringify(table.matchers[matcherKey])}`);
  }
}

for (const table of TABLES) {
  test(`hook tables: ${table.title} — every entry parses to the wrapper contract`, () => {
    assertTableContract(table, tableDoc(table));
  });
}

test("hook tables: the no-matcher PreToolUse entry runs leaf-guard.mjs before the Bash-matched entries", () => {
  const doc = tableDoc(TABLES[0]);
  const entries = doc.hooks.PreToolUse || [];
  const guardIndex = entries.findIndex((e) => !e.matcher && e.hooks.some((h) => h.command.includes("leaf-guard.mjs")));
  ok(guardIndex !== -1, "leaf-guard.mjs must be wired on a no-matcher PreToolUse entry");
  const bashIndex = entries.findIndex((e) => e.matcher === "Bash");
  ok(bashIndex === -1 || guardIndex < bashIndex, "leaf-guard entry must come before the Bash-matched entries");
});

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

/** A deep copy of the table's real doc with exactly one whole block rewritten. */
export function withOneBlockRewritten(table, find, patch) {
  const doc = structuredClone(tableDoc(table));
  let hits = 0;
  for (const [event, blocks] of Object.entries(doc[table.eventsKey])) {
    for (const block of blocks) {
      if (find(block, event)) {
        patch(block, event);
        hits++;
      }
    }
  }
  equal(hits, 1, "each mutation rewrites exactly one block");
  return doc;
}

export const MUTATIONS = [
  {
    kind: "command",
    name: "flip the leaf-guard posture from deny to allow",
    table: 0,
    find: (c) => /PreToolUse deny claude hooks\/leaf-guard\.mjs/.test(c),
    replace: (c) => c.replace(" deny ", " allow "),
    rejected: /posture is deny/,
  },
  {
    kind: "command",
    name: "flip the leaf-guard posture from deny to allow (Antigravity)",
    table: 1,
    find: (c) => /PreToolUse deny antigravity/.test(c),
    replace: (c) => c.replace(" deny ", " allow "),
    rejected: /posture is deny/,
  },
  {
    kind: "command",
    name: "flip an allow posture into a deny",
    table: 0,
    find: (c) => / UserPromptSubmit allow claude hooks\/prune-nudge\.mjs$/.test(c),
    replace: (c) => c.replace(" allow ", " deny "),
    rejected: /posture is allow/,
  },
  {
    kind: "command",
    name: "rewrite the event argument",
    table: 0,
    find: (c) => / SessionStart allow claude hooks\/ultraswarm\.mjs$/.test(c),
    replace: (c) => c.replace("SessionStart", "PreToolUse"),
    rejected: /event argument is/,
  },
  {
    kind: "command",
    name: "say the wrong host",
    table: 0,
    find: (c) => / Stop allow claude hooks\/grade-nudge\.mjs$/.test(c),
    replace: (c) => c.replace(" claude ", " antigravity "),
    rejected: /host is/,
  },
  {
    kind: "command",
    name: "drop the ${CLAUDE_PLUGIN_ROOT} anchor from the wrapper",
    table: 0,
    find: (c) => / PreToolUse deny claude hooks\/leaf-guard\.mjs$/.test(c),
    replace: (c) => c.replace("${CLAUDE_PLUGIN_ROOT}/bin/", "bin/"),
    rejected: /invokes the quoted/,
  },
  {
    kind: "command",
    name: "leave the executable unquoted",
    table: 0,
    find: (c) => / PreToolUse deny claude hooks\/leaf-guard\.mjs$/.test(c),
    replace: () => "${CLAUDE_PLUGIN_ROOT}/bin/swarm-hook.cmd PreToolUse deny claude hooks/leaf-guard.mjs",
    rejected: /parsed as a quoted wrapper/,
  },
  {
    kind: "matcher",
    name: "narrow the SessionStart matcher",
    table: 0,
    find: (block, event) => event === "SessionStart" && block.matcher === "startup|clear|compact",
    patch: (block) => { block.matcher = "startup|clear"; },
    rejected: /matcher is/,
  },
  {
    kind: "matcher",
    name: "narrow the output-guard matcher",
    table: 0,
    find: (block, event) => event === "PreToolUse" && block.matcher === "Bash|PowerShell"
      && Array.isArray(block.hooks) && block.hooks.some((hook) => /output-guard\.mjs/.test(hook.command)),
    patch: (block) => { block.matcher = "Bash"; },
    rejected: /matcher is/,
  },
  {
    kind: "matcher",
    name: "move the Antigravity guard off its empty matcher",
    table: 1,
    find: (block, event) => event === "PreToolUse" && block.matcher === ""
      && Array.isArray(block.hooks) && block.hooks.some((hook) => /leaf-guard\.mjs/.test(hook.command)),
    patch: (block) => { block.matcher = "run_command"; },
    rejected: /matcher is/,
  },
  {
    kind: "matcher",
    name: "add a matcher where the table registers none",
    table: 1,
    find: (block, event) => event === "SessionStart" && block.command !== undefined && !("matcher" in block),
    patch: (block) => { block.matcher = "run_command"; },
    rejected: /matcher is/,
  },
  {
    kind: "command",
    name: "name a target that is not in the native list",
    table: 0,
    find: (c) => / UserPromptSubmit allow claude hooks\/ultraswarm\.mjs$/.test(c),
    replace: (c) => c.replace("hooks/ultraswarm.mjs", "hooks/not-registered.mjs"),
    rejected: /is a registered native hook/,
  },
  {
    kind: "command",
    name: "embed a target outside the hooks directory (no embedded leaf path)",
    table: 0,
    find: (c) => / UserPromptSubmit allow claude hooks\/ultraswarm\.mjs$/.test(c),
    replace: (c) => c.replace("hooks/ultraswarm.mjs", "statusline/resolver.mjs"),
    rejected: /no embedded leaf path/,
  },
  {
    kind: "command",
    name: "attach a per-leaf argument",
    table: 0,
    find: (c) => / claude hooks\/dispatch-gate\.mjs$/.test(c),
    replace: (c) => `${c} --drain-first`,
    rejected: /no per-leaf argv/,
  },
  {
    kind: "command",
    name: "bypass the Antigravity adapter",
    table: 1,
    find: (c) => / antigravity \.\/hooks\/agy-hook\.mjs \.\/hooks\/skill-ack\.mjs$/.test(c),
    replace: (c) => c.replace("./hooks/agy-hook.mjs ", ""),
    rejected: /goes through/,
  },
  {
    kind: "command",
    name: "drop the ./ root prefix from an Antigravity wrapper",
    table: 1,
    find: (c) => /PreToolUse deny antigravity/.test(c),
    replace: (c) => c.replace("./bin/", "bin/"),
    rejected: /invokes the quoted/,
  },
  {
    kind: "command",
    name: "point the Antigravity inner target at a target not in the native list",
    table: 1,
    find: (c) => / antigravity \.\/hooks\/agy-hook\.mjs \.\/hooks\/skill-ack\.mjs$/.test(c),
    replace: (c) => c.replace("./hooks/skill-ack.mjs", "./hooks/not-registered.mjs"),
    rejected: /is a registered native hook/,
  },
];

// One mutant, one test: the rewritten entry is rejected, and rejected by the
// rule it attacks — not by an earlier, unrelated assertion.
for (const mutation of MUTATIONS) {
  test(`hook tables: mutant — ${mutation.name}`, () => {
    const table = TABLES[mutation.table];
    const doc = mutation.kind === "matcher"
      ? withOneBlockRewritten(table, mutation.find, mutation.patch)
      : withOneCommandRewritten(table, mutation.find, mutation.replace);
    throws(() => assertTableContract(table, doc), mutation.rejected, mutation.name);
  });
}
