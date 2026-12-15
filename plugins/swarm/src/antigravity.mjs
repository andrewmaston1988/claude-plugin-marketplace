import { execFile } from "node:child_process";
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runResult } from "./contracts.mjs";
import { resolveExecutable } from "./dispatch.mjs";
import { providerConfig, readNow } from "./providers.mjs";
import { normalizeForCompare } from "./roots.mjs";
import { antigravityExhausted, staleNotes } from "./usage.mjs";
import { classifyAntigravityStreamError, createAntigravityStreamParser } from "./antigravity-stream.mjs";
import { hasWriteTools } from "./manifest-task-policy.mjs";

// First-party Gemini 4 models only; orchestrators and 3P Claude rows are never seated.
const GEMINI4_RE = /^gemini-4-(?:neon|carbon|hydrogen)-(?:low|medium|high|xhigh)$/;

/** `agy models` tab-separated output -> seatable Gemini 4 ids in catalog order, de-duplicated. */
export function parseModels(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const id = /^(\S+)\t/.exec(line.trim())?.[1];
    if (id && GEMINI4_RE.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Resolve `agy` from config override, PATH, or Windows %LOCALAPPDATA%\agy\bin\agy.exe fallback. */
export function resolveAntigravityExecutable({
  path: configured,
  localAppData = process.env.LOCALAPPDATA,
  platform = process.platform,
  fs = nodeFs,
  _spawnSync,
  _env = process.env,
} = {}) {
  const target = typeof configured === "string" && configured.trim() ? configured.trim() : "agy";
  if (target !== "agy") return target;
  if (platform !== "win32") return "agy";
  const resolved = resolveExecutable("agy", { _platform: platform, _env, ...(_spawnSync && { _spawnSync }) });
  if (resolved !== "agy" && fs.existsSync(resolved)) return resolved;
  if (localAppData) {
    const fallback = join(localAppData, "agy", "bin", "agy.exe");
    if (fs.existsSync(fallback)) return fallback;
  }
  throw new Error(
    "Antigravity CLI (agy) not found on PATH or under %LOCALAPPDATA%\\agy\\bin\\agy.exe — install the Antigravity CLI"
  );
}

// Headless `agy -p` auto-denies a tool that needs confirmation; a writer needs
// run_command to work, so it gets the wildcard shell allow rule. Never passed for a
// read-only leaf, and never `--dangerously-skip-permissions`.
const SHELL_GRANT_SETTINGS = JSON.stringify({ permissions: { allow: ["command(*)"] } });

/** Build `agy -p --output-format stream-json` argv. Never passes --mode or --dangerously-skip-permissions. */
export function buildAntigravityArgs(task, { prompt, sessionId, schemaPath, additionalDirs } = {}) {
  const args = [
    "-p", String(prompt ?? task.prompt ?? ""),
    "--output-format", "stream-json",
    "--model", task.model,
    "--sandbox",
    "--disable-slash-commands",
  ];
  if (hasWriteTools(task.allowedTools)) args.push("--settings", SHELL_GRANT_SETTINGS);
  if (sessionId) args.push("--resume", sessionId);
  if (task.returns && schemaPath) args.push("--json-schema", schemaPath);
  const seen = new Set();
  if (task.cwd) seen.add(normalizeForCompare(task.cwd));
  const rawDirs = [
    ...(Array.isArray(task.additionalDirs) ? task.additionalDirs : task.additionalDirs ? [task.additionalDirs] : []),
    ...(Array.isArray(additionalDirs) ? additionalDirs : additionalDirs ? [additionalDirs] : []),
    ...(task.outputDir ? [task.outputDir] : []),
  ];
  for (const dir of rawDirs) {
    if (typeof dir !== "string" || !dir.trim()) continue;
    const key = normalizeForCompare(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    args.push("--add-dir", dir);
  }
  return args;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Unsupported contracts fail closed with actionable reasons. Returns null when valid. */
export function validateAntigravityTask(task, { _readFileSync = nodeFs.readFileSync, _home = homedir() } = {}) {
  const problems = [];
  if (typeof task?.model !== "string" || !task.model.trim()) {
    problems.push("Antigravity tasks require a non-empty model");
  }
  const off = task?.mcpOff ?? task?.mcp?.off ?? [];
  if (off.length) {
    const repo = task.checkoutToplevel || task.originalCwd || task.cwd;
    const configs = [
      join(_home, ".gemini", "config", "mcp_config.json"),
      ...(repo ? [join(repo, ".agents", "mcp_config.json")] : []),
    ];
    for (const file of configs) {
      try {
        const text = _readFileSync(file, "utf8");
        if (!String(text).trim()) continue;
        const config = JSON.parse(text);
        if (!isObject(config) || (config.mcpServers !== undefined && !isObject(config.mcpServers))) {
          throw new Error("invalid mcpServers");
        }
        const overlap = off.filter((name) => Object.hasOwn(config.mcpServers || {}, name));
        if (overlap.length) {
          problems.push(`Antigravity cannot switch MCP off: ${overlap.join(", ")} present in ${file}`);
        }
      } catch (error) {
        if (error.code !== "ENOENT") problems.push(`Cannot read Antigravity MCP config ${file}: ${error.message}`);
      }
    }
  }
  const settings = task?.settings;
  if (settings !== undefined) {
    if (!isObject(settings)) {
      problems.push('Antigravity settings must be a JSON object — e.g. "settings": {"env": {"X": "1"}}');
    } else {
      const refused = Object.keys(settings).filter((key) => key !== "env");
      if (refused.length) {
        problems.push(`Antigravity tasks accept only settings.env — remove ${refused.map((k) => `'${k}'`).join(", ")}`);
      }
      if (settings.env !== undefined && !isObject(settings.env)) {
        problems.push('Antigravity settings.env must be a JSON object — e.g. "settings": {"env": {"X": "1"}}');
      }
    }
  }
  const tree = task?.cwd && task?.originalCwd && task?.checkoutToplevel
    ? resolve(task.cwd, relative(task.originalCwd, task.checkoutToplevel))
    : task?.cwd;
  const allowedRoots = [tree, task?.outputDir].filter((root) => typeof root === "string" && root);
  if (Array.isArray(task?.writeRoots) && task.writeRoots.some((root) =>
    root?.kind !== "directory" || typeof root.path !== "string" ||
    !allowedRoots.some((allowed) => normalizeForCompare(root.path) === normalizeForCompare(allowed)))) {
    problems.push("Antigravity cannot confine writes to typed roots — it writes anywhere in the tree; remove writeRoots");
  }
  if (task?.effort !== undefined) {
    problems.push("Antigravity takes effort in the model id (e.g. gemini-4-neon-high) — remove effort");
  }
  if (task?.contextWindow !== undefined) {
    problems.push("Antigravity Gemini 4 models already run at 1M context — remove contextWindow");
  }
  if (task?.originalCwd && task.cwd && !task.worktreeName &&
      normalizeForCompare(task.cwd) === normalizeForCompare(task.originalCwd)) {
    problems.push("Antigravity leaves always write, so they need a scheduler tree — it cannot run in the live checkout");
  }
  return problems.length ? problems.join("; ") : null;
}

/** Classify pre-stream stderr / non-zero exits; returns null on a clean exit. */
export function classifyAntigravityExit({ code, stderr = "" } = {}) {
  const err = String(stderr || "").trim();
  if (/^(?:error:\s*)?invalid model selection\b/i.test(err)) {
    const cleaned = classifyAntigravityStreamError(err.replace(/^error:\s*/i, ""));
    return { kind: cleaned.code, message: cleaned.message };
  }
  if (/not authenticated|authentication required|not logged in|unauthenticated/i.test(err)) {
    return { kind: "login", message: "Antigravity is not logged in — run `agy` to authenticate" };
  }
  if (code === 0) return null;
  const first = err.split(/\r?\n/)[0] || "";
  return {
    kind: "runner",
    message: `Antigravity CLI exited with code ${code}${first ? `: ${first}` : ""}`,
  };
}

function runAgy(exe, args, env) {
  return new Promise((resolveRun) => {
    execFile(exe, args, { env, timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => resolveRun({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
  });
}

export async function discoverAntigravityModels(config = {}, { localAppData, fs, platform, _spawnSync, run = runAgy, env = process.env } = {}) {
  const cfg = providerConfig(config, "antigravity");
  const exe = resolveAntigravityExecutable({
    path: cfg.path,
    localAppData: localAppData ?? env.LOCALAPPDATA,
    platform,
    fs,
    _spawnSync,
    _env: env,
  });
  const out = await run(exe, ["models"], { ...env, ...(cfg.env || {}) });
  if (out.code !== 0) {
    const head = String(out.stderr || "").trim().split(/\r?\n/)[0] || "";
    throw new Error(`Antigravity models failed (exit ${out.code}) — run \`agy\` to authenticate${head ? `: ${head}` : ""}`);
  }
  const ids = parseModels(out.stdout);
  if (!ids.length) {
    throw new Error("Antigravity models listed no Gemini 4 ids — run `agy` to authenticate or update the CLI");
  }
  return ids.map((model) => ({ provider: "antigravity", model, runner: "antigravity" }));
}

function antigravityRunner(options = {}) {
  return {
    id: "antigravity",
    canEditFiles: () => true,
    createParser: (emit, context = {}) => createAntigravityStreamParser({ emit, ...context }),
    buildInvocation(task, prompt, context = {}) {
      const cfg = providerConfig(context.config || {}, "antigravity");
      const exe = options.executable || resolveAntigravityExecutable({
        path: cfg.path,
        localAppData: options.localAppData,
        platform: options.platform,
        fs: options.fs,
        _spawnSync: options._spawnSync,
      });
      const argv = buildAntigravityArgs(task, {
        prompt,
        sessionId: task.resume || task.sessionId,
        schemaPath: context.schemaPath,
        additionalDirs: context.additionalDirs || cfg.additionalDirs,
      });
      return {
        argv: [exe, ...argv],
        env: { ...(cfg.env || {}), ...(task.settings?.env || {}) },
      };
    },
    classifyExit(exit = {}, parsed = {}, task = {}, streams = {}) {
      const code = exit?.code ?? exit?.status ?? exit;
      const failure = classifyAntigravityExit({ code, stderr: streams.stderr ?? exit?.stderr });
      const answer = String(parsed?.output ?? "");
      const error = parsed?.error
        ? { code: parsed.error.code || "runner", message: String(parsed.error.message ?? parsed.error) }
        : failure
          ? { code: failure.kind, message: failure.message }
          : !answer ? { code: "no-final-message", message: "Antigravity run ended without a final assistant response" } : undefined;
      return runResult({
        provider: "antigravity",
        model: task.model || "antigravity",
        output: answer,
        terminal: !error,
        ...(parsed?.sessionId && { sessionId: parsed.sessionId }),
        ...(parsed?.usage && { usage: parsed.usage }),
        ...(error && { error }),
      });
    },
    cancel(child) { try { child?.kill?.(); } catch { /* already gone */ } },
  };
}

// Preflight blocks on live or fresh cached exhaustion (skipping windows whose reset
// has passed); stale readings warn and dispatch, and tasks with fallbackModel are exempt.
export async function antigravityPreflight(readUsage, context = {}) {
  if (context.config?.quotaPreflight === false || !readUsage) return { ok: true };
  const usage = await readUsage({ ...context, usageOptIn: true });
  if (!usage) return { ok: true };
  const nowMs = readNow(context.now);
  const exhausted = Array.isArray(usage.buckets) && usage.buckets.length
    ? antigravityExhausted(usage.buckets, nowMs)
    : Boolean(usage.exhausted);
  const blocked = (context.tasks || []).filter((task) => !task.fallbackModel);
  if (exhausted && blocked.length) {
    if (usage.provenance === "stale") {
      const held = staleNotes(usage, nowMs).join(" · ");
      context.io?.stdout?.(`⚠ Antigravity usage reads exhausted on a stale reading${held ? ` — ${held}` : ""} — dispatching anyway`);
      return { ok: true, usage };
    }
    return {
      ok: false,
      usage,
      error: `Antigravity usage is exhausted — ${blocked.map((task) => task.id).join(", ")} cannot dispatch. Add fallbackModel or re-run after reset.`,
    };
  }
  return { ok: true, usage };
}

async function readAntigravityPool(options, context = {}) {
  const { readAntigravityUsageThroughCache } = await import("./antigravity-usage.mjs");
  return readAntigravityUsageThroughCache(options, context);
}

export function createAntigravityProviderAdapter(options = {}) {
  const readUsage = options.readUsage ?? ((context = {}) => readAntigravityPool(options, context));
  return {
    id: "antigravity",
    runnerId: "antigravity",
    effortInModelId: true,
    runner: antigravityRunner(options),
    enabled: (config) => providerConfig(config, "antigravity").enabled === true,
    validateTask(task, context = {}) {
      const problems = [];
      const problem = validateAntigravityTask(task, options);
      if (problem) problems.push(...problem.split("; "));
      if (context.config && !providerConfig(context.config, "antigravity").enabled) {
        problems.push("Antigravity provider is disabled");
      }
      return problems;
    },
    capabilities: {
      discoverModels: (context = {}) => discoverAntigravityModels(context.config || {}, { ...options, ...context }),
      readUsage,
      preflight: (context = {}) => antigravityPreflight(readUsage, context),
    },
  };
}

export const defaultAntigravityProviderAdapter = createAntigravityProviderAdapter();
export const antigravityProvider = defaultAntigravityProviderAdapter;
