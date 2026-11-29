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
    const limit = countLines(ok.content);
    if (limit > 0) reads.push({ file, offset: Math.max(1, ok.readRange?.startLine ?? call.args?.offset ?? 1), limit });
  }
  return sawStart ? reads : null;
}
