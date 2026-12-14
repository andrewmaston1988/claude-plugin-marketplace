// The reset clause `usageLines` and `notableLines` share, split from
// usage.test.mjs, which is over the 500-line bar.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { formatResetTime, normalizeOllama, notableLines, usageLines } from "../src/usage.mjs";

const LONDON = "Europe/London";

const OLLAMA_OK = {
  state: "ok",
  sessionPctUsed: 12, sessionResetsAt: "2026-09-06T12:00:00Z",
  weeklyPctUsed: 83.8, resetsAt: "2026-09-12T08:00:00Z",
};

// ---- formatResetTime: local time, no arithmetic ----------------------------

test("formatResetTime: R1 an absolute instant reads in the reader's own zone, no seconds", () => {
  equal(formatResetTime("2026-09-12T08:00:00.490024+00:00", { timeZone: LONDON }), "Sat 12 Sep, 09:00");
});

test("formatResetTime: R2 the same instant in UTC differs from London BST; winter shows GMT", () => {
  equal(formatResetTime("2026-09-12T08:00:00.490024+00:00", { timeZone: "UTC" }), "Sat 12 Sep, 08:00");
  // 12 Jan is outside BST (last Sun Mar -> last Sun Oct) — London stays on GMT, no +1h.
  equal(formatResetTime("2026-01-12T08:00:00Z", { timeZone: LONDON }), "Mon 12 Jan, 08:00");
});

test("usageLines: R3 prints '— resets <formatted>' and keeps the raw ISO in the data", () => {
  const u = normalizeOllama(OLLAMA_OK);
  const lines = usageLines([u], { timeZone: LONDON });
  ok(lines.includes("ollama weekly: 83.8% — resets Sat 12 Sep, 09:00"), lines.join("\n"));
  // rendering only — the data structure still carries the raw ISO instant.
  equal(u.limits.find((l) => l.kind === "weekly").resetsAt, "2026-09-12T08:00:00Z");
});

test("notableLines: R4 weekly-exhausted and session-limit lines use the same formatter", () => {
  const exhausted = notableLines([normalizeOllama({ ...OLLAMA_OK, state: "exhausted", weeklyPctUsed: 100 })], { timeZone: LONDON });
  equal(exhausted[0], "ollama: weekly allowance exhausted, resets Sat 12 Sep, 09:00");

  const session = notableLines([normalizeOllama({ ...OLLAMA_OK, sessionPctUsed: 100 })], { timeZone: LONDON });
  equal(session[0], "ollama: session limit reached, resets Sun 6 Sep, 13:00");
});

test("formatResetTime: R5 a missing or unparseable resetsAt prints no clause, never throws", () => {
  equal(formatResetTime(null), null);
  equal(formatResetTime(undefined), null);
  equal(formatResetTime("not-a-date"), null);

  const missing = normalizeOllama({ ...OLLAMA_OK, sessionResetsAt: undefined, resetsAt: "garbage" });
  const lines = usageLines([missing], { timeZone: LONDON });
  ok(lines.every((l) => !l.includes("resets")), lines.join("\n"));

  const exhausted = notableLines([normalizeOllama({ ...OLLAMA_OK, state: "exhausted", weeklyPctUsed: 100, resetsAt: "garbage" })], { timeZone: LONDON });
  equal(exhausted[0], "ollama: weekly allowance exhausted");
});
