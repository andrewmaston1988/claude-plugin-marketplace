import "./helpers/isolate-home.mjs"; import { test } from "node:test";
import { equal, deepEqual, ok, match } from "node:assert/strict";
import { validateRow, dedupe } from "../src/scores.mjs";
import {
  DOMAIN_HINT, TASK_HINT, TOKEN_RE, PLACEHOLDER_RE, NON_DOMAINS, DOMAINS,
  checkDomain, checkTask, fieldsInUse, nearestInUse,
} from "../src/grade-fields.mjs";
import { row } from "./helpers/score-fixtures.mjs";


// ── the one wording ──────────────────────────────────────────────────────────
// The skeleton builder and every refusal quote the hints this module exports.

test("the domain hint is one wording, and every domain error quotes it", () => {
  match(DOMAIN_HINT, /one lowercase token naming the language or ecosystem the leaf worked in/);
  for (const errs of [
    checkDomain(row({ domain: "rust+plans" })),
    checkDomain(row({ domain: "code" })),
  ]) {
    ok(errs.length === 1 && errs[0].includes(DOMAIN_HINT), errs.join(" | "));
  }
});

test("a skeleton placeholder built from the hint is refused, by checkDomain and validateRow", () => {
  const untouched = `<${DOMAIN_HINT}>`;
  ok(PLACEHOLDER_RE.test(untouched));
  equal(checkDomain(row({ domain: untouched })).length, 1);
  ok(validateRow(row({ domain: untouched })).some((e) => e.startsWith("domain:")));
  match(TASK_HINT, /one lowercase token naming the kind of work the leaf did/);
});


// ── checkDomain: today's rules survive the move (guard) ──────────────────────

test("checkDomain keeps today's rules: placeholder, padding, case, composite and NON_DOMAINS fail", () => {
  deepEqual(checkDomain(row()), [], "the fixture's godot domain is valid");
  for (const bad of ["<lowercase ecosystem — e.g. godot>", "Godot", " godot ", "godot\t", "rust+plans",
    "this-repo", "repo", "repository", "project", "codebase", "general", "misc", "mixed",
    "various", "other", "unknown", "none", "code", "", undefined]) {
    const errs = checkDomain(row({ domain: bad }));
    ok(errs.length === 1 && errs[0].startsWith("domain:"), `${JSON.stringify(bad)}: ${errs.join(" | ")}`);
  }
});

test("DOMAINS: the eleven, each a legal single token and none a filler word", () => {
  deepEqual(DOMAINS, ["python", "node", "web", "rust", "android", "godot", "csharp", "shell", "docs", "visual", "research"]);
  for (const d of DOMAINS) {
    ok(TOKEN_RE.test(d) && !NON_DOMAINS.has(d), d);
  }
});


// ── checkTask ────────────────────────────────────────────────────────────────

test("checkTask: absent passes — task is optional — and a real task passes", () => {
  deepEqual(checkTask(row()), [], "the fixture row carries no task");
  deepEqual(checkTask(row({ task: "review" })), []);
  deepEqual(checkTask(row({ task: "upscale" })), []);   // image work names its own
  const valid = { ...row(), provider: "claude" };       // validateRow also wants a provider on a new write
  deepEqual(validateRow(valid), [], "a valid row with no task is a valid row");
  deepEqual(validateRow({ ...valid, task: "review" }), []);
});

test("checkTask: an untouched placeholder is refused with 'delete the field'", () => {
  const errs = checkTask(row({ task: `<${TASK_HINT}>` }));
  equal(errs.length, 1);
  ok(errs[0].startsWith("task:"), errs[0]);
  match(errs[0], /delete the field/);
  match(errs[0], /fill it in/);
});

test("checkTask: filler words are refused for a task as for a domain", () => {
  for (const bad of ["code", "general", "misc", "repo", "this-repo"]) {
    const errs = checkTask(row({ task: bad }));
    ok(errs.length === 1 && errs.some((e) => e.includes("is not a task")), `${bad}: ${errs.join(" | ")}`);
  }
});

test("checkTask: case, padding, composite and non-strings fail", () => {
  for (const bad of ["Review", " review ", "plan+review", "plan/review", 42, {}]) {
    const errs = checkTask(row({ task: bad }));
    ok(errs.length >= 1 && errs.every((e) => e.startsWith("task:")), `${JSON.stringify(bad)}: ${errs.join(" | ")}`);
  }
  // Wired through validateRow too: the same rules reach the store.
  ok(validateRow(row({ task: "code" })).some((e) => e.startsWith("task:")));
  ok(validateRow(row({ task: `<${TASK_HINT}>` })).some((e) => e.includes("delete the field")));
  deepEqual(validateRow({ ...row(), provider: "claude", task: "review" }), []);
  deepEqual(checkTask(row({ task: null })), [], "null reads as no task — the field is optional");
  deepEqual(checkTask(row({ task: "" })), [], "so does an emptied value");
});


// ── fieldsInUse ──────────────────────────────────────────────────────────────

test("fieldsInUse counts the rows it is given, most-used first, alphabetically on a tie", () => {
  const counts = fieldsInUse([
    row({ leaf: "a", domain: "rust", task: "review" }),
    row({ leaf: "b", domain: "node", task: "review" }),
    row({ leaf: "c", domain: "rust" }),
    row({ leaf: "d", domain: "python", task: "plan" }),
  ]);
  deepEqual(Object.keys(counts.domains), ["rust", "node", "python"], "most-used first");
  deepEqual(Object.keys(counts.tasks), ["review", "plan"]);
  deepEqual(counts, { domains: { rust: 2, node: 1, python: 1 }, tasks: { review: 2, plan: 1 } });
});

test("fieldsInUse: a deduped re-graded leaf counts once, and blank values count nothing", () => {
  const first = row({ leaf: "a", domain: "rust", task: "review", note: "poor" });
  const second = row({ leaf: "a", domain: "rust", task: "implementation" }); // the re-grade; same (dir, leaf)
  const counts = fieldsInUse(dedupe([first, second, row({ leaf: "b", domain: "node" })]));
  deepEqual(Object.keys(counts.domains), ["node", "rust"], "a count tie is alphabetical");
  deepEqual(counts, { domains: { rust: 1, node: 1 }, tasks: { implementation: 1 } });
  // The caller's contract, not the function's: over the RAW rows a re-grade double-counts.
  deepEqual(fieldsInUse([first, second]), { domains: { rust: 2 }, tasks: { review: 1, implementation: 1 } });
  deepEqual(fieldsInUse([]).domains, {});
  deepEqual(fieldsInUse(undefined).tasks, {});
});


// ── nearestInUse ─────────────────────────────────────────────────────────────

test("nearestInUse names the nearest in-use value within the cap", () => {
  equal(nearestInUse("javscript", { javascript: 3, rust: 1 }), "javascript", "distance 1");
  equal(nearestInUse("nods", { node: 3 }), "node", "distance 1 on a short token, cap 1");
  equal(nearestInUse("webgl", { web: 3 }), "web", "distance 2 is within the cap above 4 characters");
});

test("nearestInUse: the cap keeps short tokens and far values out of the suggestion", () => {
  equal(nearestInUse("ruby", { rust: 3 }), null, "distance 2, but a 4-character token caps at 1");
  equal(nearestInUse("recoil", { rust: 3, node: 1, python: 2 }), null, "distance over 2 from everything in use");
  equal(nearestInUse("pytho", {}), null, "nothing is in use");
  equal(nearestInUse(undefined, { rust: 1 }), null);
  equal(nearestInUse("", { rust: 1 }), null);
});

test("nearestInUse: a value already in use suggests nothing", () => {
  equal(nearestInUse("rust", { rust: 3 }), null);
  equal(nearestInUse("Rust", { rust: 3 }), null, "case aside, it is in use");
});

test("nearestInUse: equal distances break to the more-used token; closer beats more-used", () => {
  equal(nearestInUse("rusty", { rust: 1, dusty: 9 }), "dusty", "both at distance 1 — the tie goes to the most-used");
  equal(nearestInUse("rusty", { rust: 5, ruby: 50 }), "rust", "closer wins over the more-used neighbour");
});

test("fieldsInUse counts only values that validate today — a legacy filler domain is not advertised", () => {
  const inUse = fieldsInUse([{ domain: "this-repo" }, { domain: "rust+plans" }, { domain: "node", task: "code" }, { domain: "node", task: "review" }]);
  deepEqual(inUse.domains, { node: 2 });
  deepEqual(inUse.tasks, { review: 1 });
});
