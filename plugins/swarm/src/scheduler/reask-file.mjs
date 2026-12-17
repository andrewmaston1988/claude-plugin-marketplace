// The re-ask file: a leaf's submission saved where the leaf can read it, and (for a
// runner with no native schema flag) edit it in place, so a correction is a fix to a
// located error rather than a full redraft. Removed before collect.
import { mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withEngineMutation } from "../engine-claim-guard.mjs";

const REASK_DIR = ".swarm-reask";

// Parses a leaf's output, or its first fenced block, keeping the parser's own message on
// failure: it names the position. `tryParseJson` is its value-only form.
export function parseJsonDetailed(output) {
  const trimmed = String(output || "").trim();
  if (!trimmed) return { error: "empty output" };
  try { return { value: JSON.parse(trimmed) }; } catch (e) {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) {
      try { return { value: JSON.parse(fenced[1].trim()) }; } catch { /* report the whole-output error */ }
    }
    return { error: e.message };
  }
}

// Inside the leaf's own tree when it has one, so a sandboxed leaf can write it; never
// the operator's live checkout, so a tree-less leaf reads it from the results dir.
// A leaf with its own tree can write it: Codex runs `workspace-write` there and Cursor
// always writes. A tree-less leaf may be read-only, so it is never asked to edit a file.
export const reaskFileInTree = (task, taskCwd) =>
  Boolean(taskCwd && task.originalCwd && taskCwd !== task.originalCwd);

export function reaskFilePath(task, taskCwd, resultsDir) {
  const name = `${String(task.id).replace(/[^\w.-]/g, "_")}.json`;
  return reaskFileInTree(task, taskCwd)
    ? join(taskCwd, REASK_DIR, name)
    : join(resultsDir, "reask", name);
}

export function writeReaskFile(path, text, { resultsDir } = {}) {
  const write = () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(text ?? ""));
  };
  return resultsDir ? withEngineMutation(resultsDir, write) : write();
}

// The schema a re-ask tells the leaf to satisfy, when there is no native strict file.
export function writeSchemaFile(resultsDir, path, value) {
  withEngineMutation(resultsDir, () => writeFileSync(path, JSON.stringify(value)));
}

export function readReaskFile(path) {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

export function removeReaskFile(path) {
  rmSync(path, { force: true });
  if (dirname(path).endsWith(REASK_DIR)) {
    try { rmdirSync(dirname(path)); } catch { /* not empty or already gone */ }
  }
}

export const fileReaskText = (path) =>
  `Your output is saved, exactly as you submitted it, at: ${path}\n` +
  "Fix it by editing that file in place. You may write this one file even if the task says not to write files. Do not commit it.";

// For a leaf that must not edit: a compacted session has lost its answer, and this is
// how it gets it back.
export const readReaskText = (path) =>
  `Your last answer is saved at: ${path}\n` +
  "Read it, fix only the errors above, and resubmit the whole answer — do not start over.";

export const FILE_REASK_CLOSING = "Your reply is not read — the file is.";

// The edit-in-place form of `submissionReceivedText`, for a leaf that can write its own tree.
export const submissionEditText = (path, rejectedBy) =>
  `Your previous submission was received and matched the schema; it is saved at: ${path}\n` +
  `It was rejected by ${rejectedBy}. Fix it by editing that file in place — do not start over. ` +
  "You may write this one file even if the task says not to write files. Do not commit it.";

export const submissionReceivedText = (path, rejectedBy) =>
  `Your previous submission was received and matched the schema; it is saved at: ${path}\n` +
  `It was rejected by ${rejectedBy}. Re-submit it with that corrected — do not start over.`;
