// Cursor's half of the mustRead transcript check, apart from coverage.mjs to keep it under the size gate.
import { parseJsonObjectLine } from "./jsonl.mjs";

export function countLines(content) {
  const lines = String(content).split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

// A completed `readToolCall` carries the text the model saw in `content`, starting at
// `readRange.startLine`. Credit only the lines inside `content`: with `exceededLimit` it is
// a prefix, so the tail up to `totalLines` is left uncovered and surfaces as a shortfall.
export function parseCursorReadCalls(text) {
  const reads = [];
  let sawStart = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const evt = parseJsonObjectLine(raw);
    if (!evt) continue;
    if (evt.type === "system" || evt.type === "assistant") sawStart = true;
    if (evt.type !== "tool_call" || evt.subtype !== "completed") continue;
    const call = evt.tool_call?.readToolCall;
    const ok = call?.result?.success; // a rejected or errored read has no success and read nothing
    if (!ok || ok.isEmpty || typeof ok.content !== "string") continue;
    const file = ok.path || call.args?.path;
    if (!file) continue;
    const start = Math.max(1, ok.readRange?.startLine ?? call.args?.offset ?? 1);
    // Ranged reads join lines with "\n" without a trailing newline, so a slice ending on
    // a blank line (or a 1-line blank read where content === "") loses that line under
    // countLines(). When !exceededLimit on a ranged read, readRange gives the exact span;
    // whole-file reads keep countLines() so a trailing-newline ghost line is not counted.
    const ranged = call.args?.offset !== undefined || call.args?.limit !== undefined;
    const rangeLen = ranged && !ok.exceededLimit
      && Number.isInteger(ok.readRange?.startLine)
      && Number.isInteger(ok.readRange?.endLine)
      && ok.readRange.endLine >= ok.readRange.startLine
      ? ok.readRange.endLine - ok.readRange.startLine + 1
      : 0;
    const limit = Math.max(countLines(ok.content), rangeLen);
    if (limit > 0) reads.push({ file, offset: start, limit });
  }
  return sawStart ? reads : null;
}
