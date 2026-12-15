import { runnerEvent } from "./contracts.mjs";
import { parseJsonObjectLine } from "./jsonl.mjs";
import { emptyTokens, createUsageAccumulator, pickFinalTokens } from "./tokens.mjs";

// Incremental parser for `claude -p --output-format stream-json` stdout, plus
// token bookkeeping. The engine feeds raw chunks as they arrive; anything that
// is not a recognised JSONL event is silently ignored, so a provider (or an
// old CLI) that emits plain text degrades to zero events — the caller's raw
// buffer remains the source of truth for output in that case.

// Re-exported: token accounting now lives in tokens.mjs, and every importer of
// these names still reaches them through this path.
export {
  emptyTokens, usageTokens, addTokens, tokenTotal, workTokens,
  createUsageAccumulator, pickFinalTokens,
} from "./tokens.mjs";

// One tool_use block -> a short human line for the roster's activity cell.
// Argument preference: the most locating field first; nothing scalar -> bare name.
const ARG_KEYS = ["file_path", "path", "url", "command", "pattern", "query"];

export function describeToolUse(block) {
  const input = block.input || {};
  for (const k of ARG_KEYS) {
    const v = input[k];
    if (typeof v === "string" && v) {
      const arg = v.length > 40 ? v.slice(0, 39) + "…" : v;
      return `${block.name} ${arg}`;
    }
  }
  return String(block.name);
}

// Line-oriented incremental parser. feed() buffers partial lines across chunk
// boundaries; end() flushes a trailing unterminated line.
export function createStreamParser({ onUsage, onResult, onActivity, onInit, onStop } = {}) {
  let buf = "";
  const handleLine = (line) => {
    const evt = parseJsonObjectLine(line);
    if (!evt) return;
    if (evt.type === "system" && evt.subtype === "init") {
      onInit?.(evt);
    } else if (evt.type === "assistant") {
      if (evt.message?.usage) onUsage?.(evt.message.id || "?", evt.message.usage);
      // stop_reason lives on the assistant message; a clean completion ends on
      // "end_turn". A leaf cut mid-stream ends on null/tool_use/absent — the
      // signal the engine needs to catch a false-green (exit 0 but never finished).
      onStop?.(evt.message?.stop_reason);
      for (const block of evt.message?.content || []) {
        if (block?.type === "tool_use" && block.name) onActivity?.(describeToolUse(block));
      }
    } else if (evt.type === "result") onResult?.(evt);
  };
  return {
    feed(chunk) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    },
    end() {
      if (buf) handleLine(buf);
      buf = "";
    },
  };
}

function numberOrZero(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function codexUsage(usage) {
  const source = usage && typeof usage === "object" ? usage : {};
  const cacheRead = numberOrZero(source.cached_input_tokens ?? source.cache_read_input_tokens ?? source.cacheRead);
  return {
    // OpenAI counts cached input INSIDE input_tokens; Anthropic reports it beside.
    // Subtract so `input` is uncached on both. Clamp: cached > input is malformed.
    input: Math.max(0, numberOrZero(source.input_tokens ?? source.inputTokens ?? source.input) - cacheRead),
    output: numberOrZero(source.output_tokens ?? source.outputTokens ?? source.output),
    cacheCreation: numberOrZero(source.cache_creation_input_tokens ?? source.cacheCreation),
    cacheRead,
  };
}

function hasUsage(usage) {
  return Object.values(usage).some((value) => value > 0);
}

function textFromValue(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  if (typeof value.text === "string") return value.text;
  if (typeof value.delta === "string") return value.delta;
  if (typeof value.content === "string") return value.content;
  if (typeof value.output_text === "string") return value.output_text;
  if (typeof value.outputText === "string") return value.outputText;
  if (Array.isArray(value.content)) return value.content.map(textFromValue).join("");
  if (Array.isArray(value.parts)) return value.parts.map(textFromValue).join("");
  return "";
}

function itemText(item) {
  if (!item || typeof item !== "object") return "";
  return textFromValue(item.text) || textFromValue(item.content) || textFromValue(item.message) || textFromValue(item.output_text);
}

function sessionFrom(event) {
  return event.thread_id || event.threadId || event.session_id || event.sessionId || event.thread?.id || event.session?.id;
}

function modelFrom(event) {
  return event.model || event.real_model || event.realModel || event.turn?.model;
}

// Every error is normalized to { code, message }: the scheduler's failure line
// reads `error.message || error.code`, so a bare string reaches it as `undefined`
// and the reconnect text is lost. `fallbackCode` names the report site — a held
// reconnect notice is a reconnect; a hard turn failure is a runner error.
function errorFrom(event, fallbackCode) {
  const value = event.error || event.reason || event.message || event;
  if (typeof value === "string") return { code: fallbackCode, message: value };
  if (!value || typeof value !== "object") return { code: fallbackCode, message: "Codex runner failed" };
  return { code: value.code || fallbackCode, message: value.message || value.code || "Codex runner failed" };
}

function activityFrom(item) {
  if (!item || typeof item !== "object") return null;
  const kind = item.type || item.kind || item.item_type;
  if (!kind || /message|text/i.test(kind)) return null;
  const activity = { kind: "tool", type: kind };
  if (item.id) activity.id = String(item.id);
  if (item.command) activity.command = String(item.command);
  if (item.name) activity.name = String(item.name);
  if (item.status) activity.status = String(item.status);
  return activity;
}

// Codex emits interim agent messages before its answer; the last message is the leaf's output.
function finalMessage(outputById) {
  return [...outputById.values()].at(-1) || "";
}

function isMessageItem(item) {
  const kind = item.type || item.kind || item.item_type;
  return !kind || /message/i.test(kind);
}

function appendText(outputById, id, text) {
  if (!text) return { emitted: "", output: finalMessage(outputById) };
  const key = id || `item-${outputById.size}`;
  const previous = outputById.get(key) || "";
  outputById.set(key, text);
  const emitted = text.startsWith(previous) ? text.slice(previous.length) : text;
  return { emitted, output: finalMessage(outputById) };
}

function canonicalEvent(value, emit) {
  const event = runnerEvent(value);
  emit?.(event);
  return event;
}

// Normalizes Codex app-server JSONL into the runner contract. The parser only
// exposes canonical events; callers never need to depend on protocol fields.
export function createCodexStreamParser({ emit: emitCallback, onEvent, onSession, onText, onUsage, onActivity, onComplete, onError } = {}) {
  const send = (event) => {
    const canonical = canonicalEvent(event, emitCallback || onEvent);
    if (canonical.type === "session") onSession?.(canonical);
    else if (canonical.type === "text") onText?.(canonical);
    else if (canonical.type === "usage") onUsage?.(canonical);
    else if (canonical.type === "activity") onActivity?.(canonical);
    else if (canonical.type === "completed") onComplete?.(canonical);
    else if (canonical.type === "error") onError?.(canonical);
    return canonical;
  };

  let buf = "";
  let terminal = false;
  let ended = false;
  let sessionId;
  let realModel;
  let usage = emptyTokens();
  let error;
  // Codex reports a retried request as a plain `error` event and then completes
  // the turn. Held here until end(): a reconnect that recovered is not a failure.
  let pendingError;
  // Codex reports no turn count of its own, and the scheduler declines to resume
  // a session whose prior attempt completed no turn — so the count has to come
  // from here. A turn is counted on its first CONTENT (an item, text or usage),
  // never on `turn.failed`: a request that died on the way in never got a turn
  // down, and that is exactly the zero this exists to report.
  let turns = 0;
  let inTurn = false;
  const beginTurn = () => {
    if (inTurn) return;
    inTurn = true;
    turns += 1;
  };
  const outputById = new Map();
  const events = [];

  const emit = (event) => {
    const canonical = send(event);
    events.push(canonical);
    return canonical;
  };

  const recordUsage = (value) => {
    const next = codexUsage(value);
    if (!hasUsage(next)) return;
    beginTurn();
    usage = next;
    emit({ type: "usage", ...(sessionId ? { sessionId } : {}), usage });
  };

  const emitText = (value, id, { delta = false } = {}) => {
    const text = textFromValue(value);
    const key = id || `item-${outputById.size}`;
    const previous = outputById.get(key) || "";
    const result = delta
      ? appendText(outputById, key, previous + text)
      : appendText(outputById, key, text);
    if (result.emitted) {
      beginTurn();
      emit({ type: "text", ...(sessionId ? { sessionId } : {}), text: result.emitted });
    }
    return result;
  };

  const finish = (value = {}) => {
    if (terminal) return;
    const priorOutput = finalMessage(outputById);
    const finalText = textFromValue(value.output);
    if (finalText && !priorOutput) outputById.set("__final__", finalText);
    if (value.error) error = value.error;
    terminal = true;
    emit({
      type: value.error ? "error" : "completed",
      ...(sessionId ? { sessionId } : {}),
      ...(realModel ? { realModel } : {}),
      ...(hasUsage(usage) ? { usage } : {}),
      terminal: true,
      ...(value.error ? { error: value.error } : {}),
      ...(finalText && !priorOutput ? { text: finalText } : {}),
    });
  };

  const handleLine = (line) => {
    const event = parseJsonObjectLine(line);
    if (!event) return;

    const nextSession = sessionFrom(event);
    if (nextSession && !sessionId) {
      sessionId = String(nextSession);
      emit({ type: "session", sessionId });
    }
    const nextModel = modelFrom(event);
    if (nextModel) realModel = String(nextModel);

    const type = String(event.type || event.event || "");
    if (type === "thread.started" || type === "thread.created") return;

    if (type === "response.output_text.delta" || type === "output_text.delta" || type === "text.delta") {
      emitText(event.delta ?? event.text ?? event.output_text, event.item_id || event.itemId || event.id, { delta: true });
      return;
    }

    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = event.item || event.data || event;
      const id = item.id || event.item_id || event.itemId;
      const activity = activityFrom(item);
      if (activity) beginTurn();
      if (activity) emit({ type: "activity", ...(sessionId ? { sessionId } : {}), activity });
      const text = isMessageItem(item) ? itemText(item) : "";
      if (text) emitText(text, id);
      if (item.usage || event.usage) recordUsage(item.usage || event.usage);
      return;
    }

    if (type === "turn.started" || type === "turn.updated") {
      if (event.usage || event.turn?.usage) recordUsage(event.usage || event.turn.usage);
      return;
    }

    if (type === "turn.completed" || type === "response.completed") {
      recordUsage(event.usage || event.turn?.usage || event.response?.usage);
      beginTurn(); // a completed turn is a turn down, usage or not
      finish({ output: textFromValue(event.output_text || event.output) });
      return;
    }

    if (type === "turn.failed" || type === "response.failed" || type === "error" || event.error) {
      // A `type: "error"` record is Codex's reconnect notice, not a verdict on the
      // turn: hold it, and let end() fail the leaf only if nothing terminal follows.
      // Emitting a canonical error here would latch the first one for the process.
      if (type === "error") {
        pendingError = errorFrom(event, "reconnect");
        return;
      }
      error = errorFrom(event, "runner_error");
      finish({ error });
    }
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
      if (!terminal) {
        finish({
          error: pendingError ?? { code: "missing_terminal", message: "Codex stream ended without a terminal event" },
        });
      }
      return this;
    },
    events() {
      return [...events];
    },
    result() {
      return {
        ...(sessionId ? { sessionId } : {}),
        ...(realModel ? { realModel } : {}),
        output: finalMessage(outputById),
        usage,
        terminal,
        numTurns: turns,
        ...(error ? { error } : {}),
      };
    },
  };
}

// A contract-facing Claude parser. The legacy parser above remains available
// to the scheduler; this wrapper lets the runner registry expose one shape for
// both providers without changing scheduler behavior.
export function createClaudeRunnerParser(options = {}) {
  let terminal = false;
  let sessionId;
  let realModel;
  let usage = emptyTokens();
  const acc = createUsageAccumulator();
  let output = "";
  let stopReason;
  let costUsd;
  let numTurns;
  let apiKeySource;
  let error;
  const emit = options.emit || options.onEvent;
  const send = (event) => {
    const canonical = runnerEvent(event);
    emit?.(canonical);
    return canonical;
  };
  const parser = createStreamParser({
    onInit(event) {
      sessionId = event.session_id || event.sessionId;
      if (sessionId) send({ type: "session", sessionId: String(sessionId) });
      if (event.model) realModel = String(event.model);
      if (event.apiKeySource != null) apiKeySource = event.apiKeySource;
    },
    onStop(reason) {
      if (reason) stopReason = reason;
    },
    onUsage(id, value) {
      // Latest usage per message id, never a running sum: stream-json re-emits an
      // assistant message as its content blocks complete.
      acc.record(id, value);
      usage = acc.totals();
      send({ type: "usage", ...(sessionId ? { sessionId: String(sessionId) } : {}), usage });
    },
    onActivity(activity) {
      send({ type: "activity", ...(sessionId ? { sessionId: String(sessionId) } : {}), activity: { kind: "tool", label: activity } });
    },
    onResult(result) {
      // A bound `--json-schema` gives the CLI a StructuredOutput tool; its parsed value is
      // what the runner validated. `result` re-states it as the model's raw text — and is
      // prose when the tool was never called, so it stays the fallback.
      output = result.structured_output != null
        ? JSON.stringify(result.structured_output)
        : typeof result.result === "string" ? result.result : output;
      // Read BEFORE the error branch returns. A failed attempt still knows how
      // many turns it got down, and that count is the only thing telling the
      // scheduler whether there is a session worth resuming.
      if (result.num_turns != null) numTurns = result.num_turns;
      if (result.is_error === true || result.subtype === "error") {
        const schemaGiveUp = typeof result.subtype === "string"
          && result.subtype.startsWith("error_max_structured_output");
        error = {
          code: schemaGiveUp ? "schema_error" : (result.error?.code || result.error_code || "runner_error"),
          message: schemaGiveUp
            ? `Claude runner ended with ${result.subtype}`
            : typeof result.result === "string" ? result.result : "Claude runner failed",
        };
        terminal = true;
        send({
          type: "error",
          ...(sessionId ? { sessionId: String(sessionId) } : {}),
          terminal: true,
          error,
        });
        return;
      }
      const finalUsage = pickFinalTokens(result.usage, usage);
      usage = finalUsage;
      if (result.total_cost_usd != null) costUsd = result.total_cost_usd;
      if (result.num_turns != null) numTurns = result.num_turns;
      if (result.apiKeySource != null) apiKeySource = result.apiKeySource;
      terminal = true;
      send({
        type: "completed",
        ...(sessionId ? { sessionId: String(sessionId) } : {}),
        ...(realModel ? { realModel } : {}),
        usage,
        terminal: true,
      });
    },
  });
  return {
    feed(chunk) {
      parser.feed(chunk);
    },
    end() {
      parser.end();
      if (!terminal) {
        terminal = true;
        send({ type: "error", ...(sessionId ? { sessionId: String(sessionId) } : {}), terminal: true, error: { code: "missing_terminal", message: "Claude stream ended without a terminal result" } });
      }
      return this;
    },
    result() {
      return {
        ...(sessionId ? { sessionId: String(sessionId) } : {}),
        ...(realModel ? { realModel } : {}),
        output, usage, terminal,
        ...(stopReason ? { stopReason } : {}),
        ...(costUsd != null ? { costUsd } : {}),
        ...(numTurns != null ? { numTurns } : {}),
        ...(apiKeySource != null ? { apiKeySource } : {}),
        ...(error ? { error } : {}),
      };
    },
  };
}

export const runnerParserFactories = new Map();

export function registerRunnerParser(runner, factory) {
  if (typeof runner !== "string" || !runner.trim()) throw new Error("runner must be a non-empty string");
  if (typeof factory !== "function") throw new Error(`parser factory for ${runner} must be a function`);
  runnerParserFactories.set(runner.trim().toLowerCase(), factory);
  return factory;
}

export function createRunnerParser(runner, options = {}) {
  const factory = runnerParserFactories.get(String(runner || "").trim().toLowerCase());
  if (!factory) throw new Error(`No stream parser registered for runner '${runner}'`);
  return factory(options);
}

registerRunnerParser("claude", createClaudeRunnerParser);
registerRunnerParser("codex", createCodexStreamParser);
