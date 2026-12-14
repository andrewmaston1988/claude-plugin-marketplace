// Which spent limit the exhaustion line names, and what it says about it. Split
// from usage.test.mjs, which is over the 500-line bar.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { normalizeAnthropic, normalizeCodex, notableLines } from "../src/usage.mjs";

const UTC = "UTC";

// A spent model-scoped week does not block the account: the spent account
// session does, and it resets sooner. Picking the weekly first printed "weekly
// allowance exhausted" for a leaf the account session was actually holding.
test("notableLines: an account-wide session outranks a model-scoped weekly when both are spent", () => {
  const lines = notableLines([normalizeAnthropic({
    limits: [
      { kind: "session", percent: 100, resetsAt: "2026-12-14T20:00:00Z", scope: null },
      { kind: "weekly_scoped", percent: 100, resetsAt: "2026-12-20T00:00:00Z", scope: "Fable" },
    ],
    exhausted: true,
  })], { timeZone: UTC });
  equal(lines[0], "anthropic: session limit exhausted, resets Mon 14 Dec, 20:00");
});

// A window that is not one of the named ones is known only by its length. The
// line used to repeat the bucket id ("codex limit exhausted") and drop the 3h
// entirely; the reader could not tell which window was spent.
test("notableLines: a codex window names its length, not the repeated provider id", () => {
  const lines = notableLines([normalizeCodex({
    provider: "codex",
    buckets: [{
      kind: "rate-limit", limitId: "codex",
      primary: { usedPercent: 100, windowDurationMins: 180, resetsAt: 1790000000 },
    }],
    provenance: "live",
  })], { timeZone: UTC });
  equal(lines[0], "codex: 3h limit exhausted, resets Mon 21 Sep, 14:13");
});
