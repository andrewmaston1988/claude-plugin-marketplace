import { runnerEvent } from "./contracts.mjs";
import { parseJsonObjectLine } from "./jsonl.mjs";
import { addTokens, emptyTokens } from "./tokens.mjs";
import { registerRunnerParser } from "./stream.mjs";

// Antigravity `agy -p --output-format stream-json` emits `event: init | step_update | result`.
// `input_tokens` already excludes `cache_read_tokens`, and `thinking_tokens` is inside `output_tokens`.
// `result.usage` is cumulative across `--resume` turns, while DONE `step_update.usage` is per-step.
export function mapAntigravityUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return {
    input: Number(usage.input_tokens) || 0,
    output: Number(usage.output_tokens) || 0,
    cacheRead: Number(usage.cache_read_tokens) || 0,
    cacheCreation: 0,
  };
}

const TOOL_ARG_KEYS = ["Path", "path", "CommandLine", "command", "Query", "query", "SearchPath"];

function describeTool(name, params) {
  const input = params && typeof params === "object" ? params : {};
  for (const key of TOOL_ARG_KEYS) {
    const v = input[key];
    if (typeof v === "string" && v) {
      const arg = v.length > 40 ? v.slice(0, 39) + "…" : v;
      return `${name} ${arg}`;
    }
  }
  return String(name);
}

// Classify terminal result errors here so run-task.mjs:332 preserves specific error codes.
export function classifyAntigravityStreamError(rawError) {
  const text = String(rawError || "").trim();
  if (/^invalid model selection\b/i.test(text)) {
    const first = text.replace(/\r?\nAvailable models:[\s\S]*$/i, "").split(/\r?\n/)[0].trim();
    return { code: "unknown-model", message: first };
  }
  if (/not authenticated|authentication required|not logged in|unauthenticated/i.test(text)) {
    return { code: "login", message: "Antigravity is not logged in — run `agy` to authenticate" };
  }
  return { code: "antigravity_result_error", message: text || "Antigravity result reported ERROR" };
}

export function createAntigravityStreamParser({ emit: emitCallback, onEvent, resumed = false, task } = {}) {
  const sink = emitCallback || onEvent;
  const isResumed = Boolean(resumed || task?.resume);
  const send = (event) => sink?.(runnerEvent(event));

  let buf = "";
  let ended = false;
  let sessionId;
  let answer = "";
  let stepUsage = null;
  let resultUsage = null;
  let resultSeen = false;
  let terminal = false;
  let error;

  const setSession = (id) => {
    if (!id || sessionId) return;
    sessionId = String(id);
    send({ type: "session", sessionId });
  };

  const fail = (code, message) => {
    if (terminal) return;
    terminal = true;
    error = { code, message };
    send({ type: "error", ...(sessionId ? { sessionId } : {}), terminal: true, error });
  };

  const handleStep = (su) => {
    if (!su || typeof su !== "object") return;
    setSession(su.conversation_id);
    if (su.step_type === "tool" && su.state === "ACTIVE" && su.tool_name) {
      const label = describeTool(su.tool_name, su.tool_info?.parameters);
      send({ type: "activity", ...(sessionId ? { sessionId } : {}), activity: { kind: "tool", label } });
      return;
    }
    if (su.step_type === "agent_response") {
      const hasText = typeof su.text_delta === "string" && su.text_delta.length > 0;
      const label = hasText ? "responding" : "thinking";
      send({ type: "activity", ...(sessionId ? { sessionId } : {}), activity: { kind: "thinking", label } });
      if (hasText) send({ type: "text", ...(sessionId ? { sessionId } : {}), text: su.text_delta });
      if (su.state === "DONE" && su.usage) {
        const mapped = mapAntigravityUsage(su.usage);
        if (mapped) {
          stepUsage = stepUsage ? addTokens(stepUsage, mapped) : mapped;
          send({ type: "usage", ...(sessionId ? { sessionId } : {}), usage: stepUsage });
        }
      }
    }
  };

  const handleResult = (res) => {
    if (!res || typeof res !== "object") return;
    resultSeen = true;
    setSession(res.conversation_id);
    if (res.status === "ERROR" || res.error) {
      const err = classifyAntigravityStreamError(res.error || res.finished_reason);
      fail(err.code, err.message);
      return;
    }
    answer = res.structured_output != null
      ? JSON.stringify(res.structured_output)
      : String(res.response ?? "");
    if (!stepUsage && !isResumed && res.usage) {
      resultUsage = mapAntigravityUsage(res.usage);
      if (resultUsage) send({ type: "usage", ...(sessionId ? { sessionId } : {}), usage: resultUsage });
    }
  };

  const handleLine = (line) => {
    const evt = parseJsonObjectLine(line);
    if (!evt) return;
    setSession(evt.conversation_id);
    if (evt.event === "step_update") handleStep(evt.step_update);
    else if (evt.event === "result") handleResult(evt.result);
  };

  const pickedUsage = () => stepUsage || resultUsage;

  const finish = () => {
    if (terminal) return;
    if (!resultSeen) return fail("missing_terminal", "Antigravity stream ended without a terminal result");
    if (!answer.trim()) return fail("no_final_message", "Antigravity run ended without a final assistant response");
    const usage = pickedUsage();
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
      const usage = pickedUsage();
      return {
        ...(sessionId ? { sessionId } : {}),
        output: error?.code === "unknown-model" ? error.message : (error ? "" : answer),
        usage: usage || emptyTokens(),
        counted: usage !== null,
        terminal,
        ...(error ? { error } : {}),
      };
    },
  };
}

export function parseAntigravityStream(stdoutText, options = {}) {
  const parser = createAntigravityStreamParser(options);
  parser.feed(String(stdoutText ?? ""));
  parser.end();
  const r = parser.result();
  return {
    answer: r.error ? "" : r.output,
    sessionId: r.sessionId,
    usage: r.counted ? r.usage : null,
    error: r.error ? r.error.message : undefined,
    errorCode: r.error?.code,
  };
}

registerRunnerParser("antigravity", createAntigravityStreamParser);
