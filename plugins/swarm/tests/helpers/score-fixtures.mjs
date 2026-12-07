// Shared fixtures for the scores tests: a temp dir and a complete, valid stored row.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export function tmp() {
  return mkdtempSync(join(tmpdir(), "swarm-scores-"));
}

// A complete, valid row. Every rejection test below mutates exactly one field
// off this baseline, so a failure names the field it is about.
// Stamped now, so recency decay leaves its weight at 1: a fixed past date would
// age these rows by the wall clock and move every ranking with the calendar.
const FRESH = new Date().toISOString();
export function row(over = {}) {
  return {
    ts: FRESH,
    resultsDir: "C:/runs/review-1",
    leaf: "icons",
    model: "glm-5.2:cloud",
    effort: null,
    domain: "godot",
    grades: { adherence: 9, handoff: 6, truthfulness: 8, depth: 7, geometry: 8 },
    outcome: "completed",
    note: "",
    assessedBy: { session: "abc123", date: "2026-08-23" },
    mechanical: { ok: true, exit: 0, durationMs: 41000, tokens: 12000, costUsd: null, numTurns: 6, schemaRetried: false, citations: null },
    declared: { capabilities: ["tools"], contextLength: 1000000, parameterCount: 756162687872 },
    ...over,
  };
}

// A graded row with a note, the shape the aggregate tests build on.
export const graded = (over) => row({ note: "x", ...over });
