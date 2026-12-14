// The `swarm grade --init` skeleton: one row per gradeable leaf, with every
// field a machine can read off the leaf resolved here and every field that is
// judgement left for the grader. Grades are ALWAYS null — an untouched skeleton
// is unappendable by construction, so it cannot land as a grade.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { UNIVERSAL, CAPABILITY, OUTCOMES, INFRA_OUTCOMES } from "./aspects.mjs";
import { listLeaves as defaultListLeaves } from "./results.mjs";
import { DOMAIN_HINT, TASK_HINT, fieldsInUse } from "./grade-fields.mjs";
import { dedupe } from "./scores.mjs";

// The placeholder a row keeps when the leaf's own record does not settle it.
export const OUTCOME_CHOICES = `<${OUTCOMES.join(" | ")}>`;

// The same wording `validateRow` quotes — one word for the form and the error.
const DOMAIN_CHOICES = `<${DOMAIN_HINT}>`;
const TASK_CHOICES = `<${TASK_HINT}>`;

// How many in-use values the printed line names before it counts the rest.
// The skeleton keeps the full map; this line is a prompt, not the store.
const IN_USE_SHOWN = 8;

// A note is a prompt to the grader, not an essay.
const NOTE_MAX = 200;

const hasOutput = (result) => typeof result?.output === "string" && result.output.trim().length > 0;

// `harness` is deliberately absent: it is the grader's diagnosis after reading
// the transcript, never a state the engine can read off the record.
const RECORDED_INFRA = INFRA_OUTCOMES.filter((o) => o !== "harness");

// Only the leaf's own recorded state, and only where it is unambiguous.
// `wrong` is never pre-filled — it is the judgement the grader is here to make —
// and a leaf that produced no output cannot be called `completed` however it
// exited, so it keeps the placeholder unless the record says timeout/failed.
// A recorded failure class wins over the generic failure arm: the provider
// running dry is a fact about the machinery, not about the model.
export function outcomeFor(result) {
  if (!result || typeof result !== "object") return OUTCOME_CHOICES;
  if (result.timedOut === true) return "timeout";
  if (RECORDED_INFRA.includes(result.failureClass)) return result.failureClass;
  if (result.ok === false) return "failed";
  if (result.ok === true && hasOutput(result)) return "completed";
  return OUTCOME_CHOICES;
}

// The leaf's own opening claim: its TL;DR line when it wrote one, else whatever
// it said first.
export function tldrLine(output) {
  if (typeof output !== "string") return "";
  const lines = output.split("\n").map((line) => line.replace(/\r$/, "").trim());
  const line = lines.find((l) => /^tl;dr/i.test(l)) || lines.find((l) => l) || "";
  return line.length > NOTE_MAX ? `${line.slice(0, NOTE_MAX)}…` : line;
}

// Quoted and attributed, so the grader reads the leaf's claim rather than a
// verdict someone already reached for them.
export function noteFor(result) {
  // The engine's own measurement, not the leaf's claim: its work never reached a commit.
  if (result?.errorCode === "UNCOMMITTED_WORK" && result.uncommitted) {
    const { files, commitsAhead } = result.uncommitted;
    const left = files === null ? "tree could not be measured" : `${files} uncommitted file${files === 1 ? "" : "s"} left in the tree`;
    return `engine: ${left}, ${commitsAhead} commit${commitsAhead === 1 ? "" : "s"} ahead (UNCOMMITTED_WORK)`;
  }
  const line = tldrLine(result?.output);
  return line ? `leaf says: "${line}"` : "";
}

// The whole `grade --init` action — list the gradeable leaves, write the
// skeleton, hand back the lines to print. It lives here rather than in the CLI
// so the argv layer stays argv: `{ error }` on refusal, `{ path, lines }` on a
// skeleton written.
// `rows` is the whole scores store, injected (the CLI reads it) so the
// in-use list is visible where the grader is about to write a value. It is
// deduped first: a re-graded leaf must count once, not once per re-grade.
export function gradeInit(dir, { listLeaves = defaultListLeaves, rows = [] } = {}) {
  const resultsDir = resolve(dir);
  const leaves = listLeaves(resultsDir, { gradeable: true });
  if (!leaves.length) {
    return { error: `swarm: no gradeable leaves with results in ${resultsDir} — agentless nodes carry no model, so there is nothing to grade. To excuse it, run: swarm grade --waive \"${resultsDir}\" --reason "<why>"` };
  }
  const inUse = fieldsInUse(dedupe(rows));
  const path = join(resultsDir, "grades.json");
  writeFileSync(path, JSON.stringify(buildSkeleton(leaves, { resultsDir, rows }), null, 2) + "\n");
  return {
    path,
    lines: [
      path,
      inUseLine("domains", inUse.domains),
      inUseLine("tasks", inUse.tasks),
      `${leaves.length} gradeable leaf/leaves. Grade the four universal aspects 1-10 on every row; leave a`,
      "capability aspect null unless the leaf stressed it. Drop `grades` entirely on a row whose leaf",
      "produced no output (failed / timeout / session-died / not-capable / quota / rate-limited / harness), then:",
      `  swarm grade --file ${path}`,
    ],
  };
}

// Most-used first, as `fieldsInUse` orders them; the tail is counted, not
// dropped silently, so the grader knows the list is longer than one line.
function inUseLine(label, counts) {
  const entries = Object.entries(counts || {});
  if (!entries.length) return `in use — ${label}: (nothing stored yet)`;
  const shown = entries.slice(0, IN_USE_SHOWN).map(([name, n]) => `${name} ${n}`);
  const rest = entries.length - shown.length;
  return `in use — ${label}: ${shown.join(", ")}${rest ? `, +${rest} more` : ""}`;
}

export function buildSkeleton(leaves, { resultsDir, rows = [] }) {
  return {
    resultsDir,
    session: "<this session's id>",
    // What is already in use, so a new value is a deliberate act. Most-used
    // first; `grade --file` ignores this block, it is for the reader.
    inUse: fieldsInUse(dedupe(rows)),
    rows: leaves.map((l) => ({
      // No model or provider beside the grades: rows from different vendors sit side by side,
      // and grade --file reads the identity from the result on disk.
      leaf: l.id,
      read: { result: l.resultPath, transcript: l.transcriptPath },
      domain: DOMAIN_CHOICES,
      // A task is the kind of work, not the ecosystem. Optional on stored rows,
      // but the skeleton asks every grader to decide it explicitly.
      task: TASK_CHOICES,
      outcome: outcomeFor(l.result),
      note: noteFor(l.result),
      grades: {
        ...Object.fromEntries(UNIVERSAL.map((a) => [a, null])),
        ...Object.fromEntries(CAPABILITY.map((a) => [a, null])),
      },
    })),
  };
}
