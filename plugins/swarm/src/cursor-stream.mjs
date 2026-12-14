import { runnerEvent } from "./contracts.mjs";
import { parseJsonObjectLine } from "./jsonl.mjs";
import { emptyTokens } from "./tokens.mjs";
import { registerRunnerParser } from "./stream.mjs";

// Cursor `agent -p --output-format stream-json` NDJSON. The terminal `result.result`
// concatenates every assistant segment with no separator, so the answer is the LAST
// complete `assistant` event instead. Init `model` is a display string ("Grok 4.7 256K
// Low"), so it never becomes the model id; `thinking` deltas are ignored.

// result.usage -> the four-bucket token shape. reasoningTokens is already inside
// outputTokens' billing view, so adding it would double count. No usage = uncounted (null).
export function mapCursorUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return {
    input: Number(usage.inputTokens) || 0,
    output: Number(usage.outputTokens) || 0,
    cacheRead: Number(usage.cacheReadTokens) || 0,
    cacheCreation: Number(usage.cacheWriteTokens) || 0,
  };
}

function assistantText(evt) {
  const content = evt.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
}

function toolName(evt) {
  const call = evt.tool_call;
  return call && typeof call === "object" ? Object.keys(call).find((k) => k.endsWith("ToolCall")) : undefined;
}

// A rejected shell call never ran, so none of its programs ran. Program identity is
// the basename, so `/home/u/.cargo/bin/cargo` and `cargo` are the same program.
// `cd` is a builtin that only ever prefixes a command; it never counts as a refusal.
function shellPrograms(shell) {
  const commands = Array.isArray(shell?.args?.simpleCommands) ? shell.args.simpleCommands : [];
  return commands
    .map((command) => String(command ?? "").split(/[\\/]/).pop())
    .filter((program) => program && program !== "cd");
}

export function createCursorStreamParser({ emit: emitCallback, onEvent } = {}) {
  const sink = emitCallback || onEvent;
  const send = (event) => {
    const canonical = runnerEvent(event);
    sink?.(canonical);
  };
  let buf = "";
  let ended = false;
  let sessionId;
  let answer = "";
  let endedOnTool = false;
  let usage = null;
  let terminal = false;
  let resultSeen = false;
  let error;
  const refused = new Map(); // program -> first refused command
  const accepted = new Set();

  const recordShell = (shell) => {
    const programs = shellPrograms(shell);
    if (!programs.length) return;
    const rejected = shell?.result?.rejected;
    if (rejected) {
      const command = typeof rejected.command === "string" ? rejected.command : String(shell?.args?.command ?? "");
      for (const program of programs) if (!refused.has(program)) refused.set(program, command);
    } else {
      for (const program of programs) accepted.add(program);
    }
  };

  const fail = (code, message) => {
    if (terminal) return;
    terminal = true;
    error = { code, message };
    send({ type: "error", ...(sessionId ? { sessionId } : {}), terminal: true, error });
  };

  const handleLine = (line) => {
    const evt = parseJsonObjectLine(line);
    if (!evt) return;
    if (evt.session_id && !sessionId) {
      sessionId = String(evt.session_id);
      send({ type: "session", sessionId });
    }
    if (evt.type === "assistant") {
      const text = assistantText(evt);
      if (!text) return;
      answer = text;
      endedOnTool = false;
      send({ type: "text", ...(sessionId ? { sessionId } : {}), text });
    } else if (evt.type === "tool_call") {
      endedOnTool = true;
      const name = toolName(evt);
      if (name && evt.subtype === "started") send({ type: "activity", ...(sessionId ? { sessionId } : {}), activity: { tool: name.replace(/ToolCall$/, "") } });
      if (evt.subtype === "completed" && evt.tool_call?.shellToolCall) recordShell(evt.tool_call.shellToolCall);
    } else if (evt.type === "thinking") {
      // Liveness only — the reasoning text never leaves the parser.
      send({ type: "activity", ...(sessionId ? { sessionId } : {}), activity: { kind: "thinking", label: "thinking" } });
    } else if (evt.type === "result") {
      resultSeen = true;
      usage = mapCursorUsage(evt.usage);
      if (usage) send({ type: "usage", ...(sessionId ? { sessionId } : {}), usage });
      if (evt.is_error === true || (evt.subtype && evt.subtype !== "success")) {
        fail("cursor_result_error", String(evt.result || `Cursor result ${evt.subtype || "is_error"}`));
      }
    }
  };

  const finish = () => {
    if (terminal) return;
    if (!resultSeen) return fail("missing_terminal", "Cursor stream ended without a terminal result");
    if (endedOnTool || !answer) return fail("no_final_message", "Cursor run ended on a tool call with no final assistant message");
    terminal = true;
    send({ type: "completed", ...(sessionId ? { sessionId } : {}), ...(usage ? { usage } : {}), terminal: true });
  };

  return {
    feed(chunk) {
      if (ended) return;
      buf += String(chunk ?? "");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    },
    end() {
      if (ended) return this;
      if (buf) handleLine(buf);
      buf = "";
      ended = true;
      finish();
      return this;
    },
    result() {
      // Only programs that never ran in an accepted call: a refused `git` that was
      // retried successfully is not a refusal the leaf needed to report.
      const shellRefused = [...refused]
        .filter(([program]) => !accepted.has(program))
        .map(([program, command]) => ({ program, command }));
      return {
        ...(sessionId ? { sessionId } : {}),
        output: error ? "" : answer,
        usage: usage || emptyTokens(),
        counted: usage !== null,
        terminal,
        ...(error ? { error } : {}),
        ...(shellRefused.length ? { shellRefused } : {}),
      };
    },
  };
}

// Whole-stdout form: { answer, sessionId, usage, error }. `error` is set when the run
// has no usable final message; usage is null when the result carried none.
export function parseCursorStream(stdoutText) {
  const parser = createCursorStreamParser();
  parser.feed(String(stdoutText ?? ""));
  parser.end();
  const r = parser.result();
  return {
    answer: r.error ? "" : r.output,
    sessionId: r.sessionId,
    usage: r.counted ? r.usage : null,
    error: r.error ? r.error.message : undefined,
  };
}

registerRunnerParser("cursor", createCursorStreamParser);
