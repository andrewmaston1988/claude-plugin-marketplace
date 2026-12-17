// The engine's top-level leaf primitives: default io, the two template passes,
// failure classification, the stop valve's pick, and the one dispatch path.
import { freemem } from "node:os";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { toSpawnable, buildDispatch } from "../dispatch.mjs";
import { strictSchema } from "../native-schema.mjs";
import { resultPath, readResult } from "../results.mjs";
import { withEngineMutation } from "../engine-claim-guard.mjs";
import { createRunnerParser, emptyTokens } from "../stream.mjs";
import { createLogLineFilter } from "../log-line-filter.mjs";
import { createSnapshotWriter, liveViewLines, out } from "../ui.mjs";
import { TEMPLATE_RE } from "../coverage.mjs";
import { matchQuota, matchRateLimit, DEFAULT_QUOTA_PATTERNS } from "../quota.mjs";
import { normalizeForCompare } from "../roots.mjs";
import { hasWriteTools, resolveWorktreeName, leafWriteGuardRoots } from "../manifest-task-policy.mjs";
import { loopStallMs, nextStallCredit } from "./loop-stall.mjs";
import { appendRunLog } from "../runlog-append.mjs";
import { reapAndLog, reapLeaves } from "../reap.mjs";
import { listProcessesAsync } from "../process-listing.mjs";
import { hostId } from "../wsl/paths.mjs";

const EXIT_DRAIN_MS = 2000;
const GIT_LOCATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];
const TRANSIENT_STARTUP_RETRIES = 3;
const TRANSIENT_STARTUP_BASE_MS = 250;

// Default io: real spawn (with Windows .cmd resolution), real fetch/clock,
// roster snapshots + closing lines to stdout. Every part is injectable so
// tests never hit the network or a real claude.
export function makeDefaultIo({ platform = process.platform, spawnSync = nodeSpawnSync } = {}) {
  return {
    spawn: (cmd, args, opts) => {
      const s = toSpawnable([cmd, ...args]);
      return nodeSpawn(s.cmd, s.args, opts);
    },
    killTree: (child) => {
      if (platform === "win32") {
        try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 }); } catch { /* best effort */ }
      } else {
        try { child.kill(); } catch { /* already gone */ }
      }
    },
    reap: (records, opts) => reapLeaves(records, { platform, spawnSync, ...opts }),
    // Only Windows samples lineage; POSIX leaves are their own process group.
    listProcesses: platform === "win32" ? () => listProcessesAsync() : undefined,
    exitDrainMs: EXIT_DRAIN_MS,
    fetch: (...a) => globalThis.fetch(...a),
    now: () => Date.now(),
    freeMemMb: () => freemem() / 1048576,
    stdout: out,
    snapshot: createSnapshotWriter(),
    maxLines: liveViewLines(),
    env: process.env,
  };
}

// Materialize {{result:id}} / {{resultPath:id}} against completed dep results.
// Returns the substituted prompt plus a record of every dep whose output was cut
// to fit the cap. Truncation is never silent: a verifier fed a PREFIX of its
// finder's findings would report the rest as checked when nothing checked them.
export function substituteTemplates(prompt, resultsDir, cap) {
  const truncations = [];
  const substituted = prompt.replace(TEMPLATE_RE, (whole, kind, id) => {
    if (kind === "resultPath") return resultPath(resultsDir, id);
    const res = readResult(resultsDir, id);
    const out = String(res?.output ?? "");
    if (out.length <= cap) return out;
    truncations.push({ depId: id, kept: cap, total: out.length });
    return out.slice(0, cap);
  });
  return { prompt: substituted, truncations };
}

const ITEM_RE = /\{\{(item(?:\.[^}]*)?|index)\}\}/g;

// Materialize {{item}}/{{item.field}}/{{index}} for one forEach clone. Runs at
// clone time and the result is final — launch never re-scans it, so item data
// that happens to contain template syntax stays literal (leaf outputs are
// untrusted data, not templates).
export function substituteItems(prompt, item, index) {
  return prompt.replace(ITEM_RE, (whole, expr) => {
    if (expr === "index") return String(index);
    let v = item;
    if (expr !== "item") {
      for (const seg of expr.slice(5).split(".")) {
        v = v !== null && typeof v === "object" && !Array.isArray(v) && Object.hasOwn(v, seg) ? v[seg] : undefined;
        if (v === undefined) break;
      }
    }
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

// Classify a non-zero completion. Quota exhaustion outranks rate limits (a
// message can mention both; exhaustion is temporal — hours — while rate limits
// clear in seconds and are worth in-run retries). The only error-classification
// logic in the engine.
export function classifyFailure({ timedOut, output, stopped, provider }, quotaPatterns = DEFAULT_QUOTA_PATTERNS) {
  if (stopped) return "failed:stopped";
  if (timedOut) return "failed:timeout";
  if (matchQuota(output, { patterns: quotaPatterns, provider })) return "quota";
  if (matchRateLimit(output, { provider })) return "rate-limited";
  return "failed";
}

// The valve's target pick. Undefined when no id currently reads "running" —
// a stale `running` entry mid-settle must be a no-op, never a crash. `state`
// lags real liveness until the terminal record() call, so also require the
// child process itself to still be alive.
export function pickNewestRunning(ids, state, startedAt, children) {
  const alive = (id) => {
    const child = children.get(id);
    return child != null && child.exitCode === null && child.signalCode === null;
  };
  const runningIds = ids.filter((id) => state.get(id) === "running" && alive(id));
  if (runningIds.length === 0) return undefined;
  return runningIds.reduce((a, b) => ((startedAt.get(b) ?? 0) > (startedAt.get(a) ?? 0) ? b : a));
}

// The strict copy codex demands, beside the transcript it belongs to. None when the
// schema has no strict form: codex then runs unbound and the re-ask is the backstop.
export function writeStrictSchema(resultsDir, id, returns) {
  const strict = strictSchema(returns);
  if (strict === null) return undefined;
  const path = join(resultsDir, `${id}.schema.json`);
  withEngineMutation(resultsDir, () => writeFileSync(path, JSON.stringify(strict, null, 2)));
  return path;
}

// The write guard's roots are appended at SPAWN, not normalize; one typed list each runner
// translates (Claude: the PreToolUse guard in `--settings`; Codex: SWARM_WRITE_GUARD_ROOTS).
// Roots frozen at normalize name the wrong tree for a forEach clone, the wrong provider for
// a quota fallback, and miss the generated digest. `repo` is the context `prepareIsolation`
// used, so the guard and isolation resolve ONE tree; `listMemo` bounds the git probe.
function withWriteGuardRoots(task, resultsDir, cfg, listMemo) {
  if (!resultsDir || task.isDigest || !hasWriteTools(task.allowedTools)) return task;
  const roots = leafWriteGuardRoots({
    worktreeName: resolveWorktreeName(task),
    resultsDir,
    outputDir: task.outputDir,
    cfg,
    repo: task.originalCwd || task.cwd,
    listMemo,
  });
  if (!roots.length) return task;
  const existing = Array.isArray(task.writeRoots) ? task.writeRoots : [];
  const seen = new Set(existing.map((target) => normalizeForCompare(target?.path)).filter(Boolean));
  const appended = roots
    .filter((path) => !seen.has(normalizeForCompare(path)))
    .map((path) => ({ path, kind: "directory" }));
  return appended.length ? { ...task, writeRoots: [...existing, ...appended] } : task;
}

// Exported for src/ask.mjs — interrogation reuses the exact dispatch path.
export function runTask(task, prompt, cfg, io, leafLog, { onTokens, onActivity, onChild, onSession } = {}, runtime = {}) {
  return new Promise((settleTask) => {
    // A runner's tree prep (Cursor's per-tree hooks file) is undone on every exit
    // path, before the caller collects the tree.
    let restoreTree = null;
    const resolve = (value) => {
      try { restoreTree?.(); } catch { /* best-effort: never lose the result */ }
      settleTask(value);
    };
    // Codex only accepts a schema in strict form, and the builders stay pure — so the
    // strict copy is written here, where resultsDir already is. A refused write (a busy
    // mutex or a displaced claim) settles a failed leaf row like any dispatch error; it
    // must never reject the scheduler's promise.
    let dispatch, schemaPath;
    try {
      schemaPath = task.returns && runtime.resultsDir
        ? writeStrictSchema(runtime.resultsDir, task.id, task.returns)
        : undefined;
      // One git-listing memo per scheduler pass: `runtime` is the object the scheduler
      // hands every leaf of one run (scheduler.mjs), mirroring `runtime.identity`. A
      // caller may supply its own; otherwise the first leaf creates it.
      const listMemo = runtime.listMemo ?? (runtime.listMemo = new Map());
      dispatch = buildDispatch(withWriteGuardRoots(task, runtime.resultsDir, cfg, listMemo), prompt, cfg, {
        providerRegistry: runtime.providerRegistry,
        runnerRegistry: runtime.runnerRegistry,
        cache: runtime.cache,
        schemaPath,
      });
    } catch (e) {
      const done = () => resolve({
        ok: false, exit: null, durationMs: 0, output: `dispatch error: ${e.message}`, raw: "", timedOut: false,
        tokens: emptyTokens(), errorCode: e.code || "DISPATCH_ERROR",
        ...(task.provider && { provider: task.provider }),
      });
      if (leafLog) leafLog.end(done);
      else done();
      return;
    }
    const { argv, env, provider, runner, parser: parserName } = dispatch;
    const runnerDescriptor = runtime.runnerRegistry?.get?.(runner);
    const started = io.now();
    // An inherited CORRELATION_ID wins (a pipeline-launched swarm keeps its id); the default names
    // the run too, since a reap reads the id as a lineage proof. SWARM_LEAF is spread LAST so no
    // env can unset it.
    const leafEnv = {
      ...(io.env || process.env),
      CORRELATION_ID: (io.env || process.env).CORRELATION_ID || `swarm:${runtime.resultsDir ? `${basename(runtime.resultsDir)}:` : ""}${task.id}`,
      ...env,
      SWARM_WRITE_GUARD_ROOTS: env.SWARM_WRITE_GUARD_ROOTS ?? "",
      SWARM_LEAF: "1",
      ...(task.leafGuard && { SWARM_LEAF_GUARD: task.leafGuard.command, SWARM_LEAF_GUARD_PROJECT: task.leafGuard.name }),
    };
    // A git `!` alias exports these; a leaf inheriting them runs its git against the wrong repo.
    for (const v of GIT_LOCATION_VARS) delete leafEnv[v];
    const flushLog = () => new Promise((res) => {
      if (!leafLog || leafLog.writableFinished) return res();
      leafLog.end(res);
    });
    const maxTransientRetries = io.transientStartupRetries ?? TRANSIENT_STARTUP_RETRIES;
    const baseBackoffMs = io.transientStartupBackoffMs ?? TRANSIENT_STARTUP_BASE_MS;

    const runAttempt = (attempt) => {
    let child;
    try {
      child = io.spawn(argv[0], argv.slice(1), {
        cwd: task.cwd,
        env: leafEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        // Its own process group, so a reap can kill whatever the leaf left running (POSIX).
        detached: process.platform !== "win32",
      });
    } catch (e) {
      // same contract as settle(): the log is durable before the task resolves
      const done = () => resolve({
        ok: false, exit: null, durationMs: 0, output: `spawn error: ${e.message}`, raw: "", timedOut: false,
        tokens: emptyTokens(), errorCode: e.code, provider, runner,
      });
      if (leafLog) leafLog.end(`spawn error: ${e.message}\n`, done);
      else done();
      return;
    }
    // Recorded so a stop (even from a later process, after this engine died) can find the tree.
    const record = child.pid && runtime.resultsDir ? { id: task.id, pid: child.pid, startedMs: started, corr: leafEnv.CORRELATION_ID, host: hostId() } : null;
    // A log that cannot be written must not lose the child: the reap still has the live handle.
    const logLeaf = (fields) => {
      if (!record) return;
      try { appendRunLog(runtime.resultsDir, { ts: new Date().toISOString(), ...fields }); } catch { /* record only */ }
    };
    logLeaf({ event: "leaf-spawn", ...record });
    onChild?.(child);
    let raw = "";
    let stdout = "", stderr = "";
    let timedOut = false;
    let settled = false;
    let drain = null;
    let exitCode = null;
    // Exit is a boolean, not a code comparison: the code is null on a signal kill,
    // and an exited child must not be reported as a timeout even then.
    let exited = false;
    // Every runner emits the same contract. Raw stdout/stderr is retained only
    // for diagnostics and failure classification; it never decides whether a
    // non-Claude runner completed successfully.
    const events = [];
    let streamError = null;
    const emit = (event) => {
      events.push(event);
      if (event.type === "session" && event.sessionId) onSession?.(event.sessionId);
      if (event.type === "usage" && event.usage) onTokens?.(event.usage);
      if (event.type === "activity" && event.activity) {
        const activity = typeof event.activity === "string"
          ? event.activity
          : event.activity.label || event.activity.name || event.activity.command || JSON.stringify(event.activity);
        onActivity?.(activity);
      }
      if (event.type === "error") streamError = event.error || { code: "runner_error", message: "runner failed" };
    };
    const parser = typeof runnerDescriptor?.createParser === "function"
      ? runnerDescriptor.createParser(emit, { task, config: cfg, provider, runner })
      : createRunnerParser(parserName, { emit });
    // Progressive capture: stream to results/<id>.log as data arrives so a
    // user can tail an individual leaf mid-run (with stream-json, the tail
    // shows tool-call events live).
    const logFilter = createLogLineFilter((chunk) => leafLog?.write(chunk));
    child.stdout?.on("data", (d) => { raw += d; stdout += d; logFilter.push(d); parser.feed(String(d)); });
    child.stderr?.on("data", (d) => { raw += d; stderr += d; leafLog?.write(d); });
    const armDrain = () => {
      if (drain || settled) return;
      drain = setTimeout(() => {
        // The engine is about to cut streams the leaf's descendants still hold
        // open. Say so in the leaf's own log, or the truncated tail reads as a
        // leaf that stopped talking.
        logFilter.end();
        leafLog?.write(`[swarm] exit drain fired after ${io.now() - started} ms (exit ${exitCode}); output streams closed by the engine\n`);
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
        settle(exitCode);
      }, io.exitDrainMs ?? EXIT_DRAIN_MS);
      if (drain.unref) drain.unref();
    };
    child.on("exit", (code) => { exitCode = code; exited = true; armDrain(); });
    // The budget is charged for live loop time only: a blocked loop also blocks the
    // leaf's own callbacks, so a stall must not read as the leaf having hung.
    let chargedStallMs = loopStallMs();
    let creditMs = 0;
    let timer = null;
    const armTimeout = (ms) => {
      timer = setTimeout(() => {
        // Already exited: the drain armed at exit will settle with the real code.
        // Marking a timeout here would report completed work as a false failure.
        if (exited) return;
        const next = nextStallCredit({
          stallMs: loopStallMs(), chargedMs: chargedStallMs, creditMs, timeoutMs: task.timeoutMs,
        });
        if (next.extra > 0) {
          chargedStallMs = next.chargedMs;
          creditMs = next.creditMs;
          armTimeout(next.extra);
          return;
        }
        timedOut = true;
        armDrain();
        try { reapAndLog(io, runtime.resultsDir, record ? [record] : [], { children: new Map([[task.id, child]]) }); } catch { /* best effort */ }
      }, ms);
      if (timer.unref) timer.unref();
    };
    armTimeout(task.timeoutMs);
    const settle = (exit, errMsg, errorCode) => {
      if (settled) return;
      settled = true;
      logFilter.end();
      clearTimeout(timer);
      clearTimeout(drain);
      logLeaf({ event: "leaf-settle", id: task.id, settledMs: io.now() });
      parser.end();
      if (errMsg) raw += (raw ? "\n" : "") + errMsg;
      const parsed = parser.result();
      let classified = null;
      try {
        classified = runnerDescriptor?.classifyExit?.(exit, parsed, { ...task, provider }, { stdout, stderr });
      } catch (e) {
        streamError ||= { code: "runner_classify", message: e.message };
      }
      // Generic transient-startup retry (e.g. Windows file-lock rename races in a CLI).
      // Keeps leafLog open and retries the exact same invocation (preserving --resume).
      if (!timedOut && classified?.error?.code === "transient-startup" && attempt < maxTransientRetries) {
        const delayMs = baseBackoffMs === 0 ? 0 : Math.round(baseBackoffMs * Math.pow(2, attempt) + Math.random() * baseBackoffMs);
        leafLog?.write(`[swarm] transient startup failure (${classified.error.message}), retrying (${attempt + 1}/${maxTransientRetries}) in ${delayMs}ms\n`);
        const retryTimer = setTimeout(() => runAttempt(attempt + 1), delayMs);
        if (retryTimer.unref) retryTimer.unref();
        return;
      }
      // The Claude CLI has a supported legacy/plain-text mode in the wild. It
      // produces no canonical data at all, so retain the old raw-output escape
      // hatch only for Claude. Codex and future runners must emit a terminal
      // contract event or they fail closed.
      const hadCanonicalData = events.some((event) => event.type !== "error");
      const legacyPlain = parserName === "claude"
        && (!streamError || streamError.code === "missing_terminal")
        && !hadCanonicalData && (
        raw.trim().length > 0 || (exit === 0 && !timedOut)
      );
      const parsedError = legacyPlain ? null : (streamError?.code === "missing_terminal" && classified?.error ? classified.error : streamError || parsed?.error || classified?.error);
      const terminal = classified?.terminal ?? parsed?.terminal === true;
      const cleanFinish = legacyPlain || (terminal && !parsedError);
      const stopReason = parsed?.stopReason || (cleanFinish && parserName === "claude" ? "end_turn" : null);
      const failPrefix = parsedError && parsedError.code !== "missing_terminal"
        ?`leaf ended with a runner error: ${parsedError.message || parsedError.code}`
        : "leaf terminated mid-stream (no terminal event) — its session died before completing; re-dispatch a fresh manifest, do not kill or diff-hunt.";
      const output = cleanFinish
        ? (parsed?.output || (legacyPlain ? String(raw) : ""))
        : `${failPrefix}\n${parsed?.output || String(raw)}`;
      flushLog().then(() => resolve({
        ok: exit === 0 && !timedOut && !parsedError && cleanFinish,
        exit,
        durationMs: io.now() - started,
        output: output || (cleanFinish ? String(classified?.output || "") : output),
        raw: String(raw),
        stopReason,
        timedOut,
        errorCode: errorCode || parsedError?.code,
        tokens: parsed?.usage || emptyTokens(),
        costUsd: parsed?.costUsd,
        numTurns: parsed?.numTurns,
        realModel: parsed?.realModel ?? null,
        sessionId: parsed?.sessionId ?? null,
        apiKeySource: parsed?.apiKeySource ?? null,
        provider,
        runner,
      }));
    };
    child.on("error", (e) => settle(null, `spawn error: ${e.message}`, e.code));
    child.on("close", (code) => settle(code));
    };
    try {
      restoreTree = dispatch.prepare?.(task.cwd) ?? null;
    } catch (e) {
      leafLog?.write(`[swarm] runner tree prep failed: ${e.message}\n`);
    }
    runAttempt(0);
  });
}
