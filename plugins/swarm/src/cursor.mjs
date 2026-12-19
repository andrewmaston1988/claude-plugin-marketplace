import { execFile } from "node:child_process";
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runResult } from "./contracts.mjs";
import { matchQuota, matchRateLimit } from "./quota.mjs";
import { providerConfig } from "./providers.mjs";
import { normalizeForCompare } from "./roots.mjs";
import "./cursor-stream.mjs"; // registers the "cursor" runner parser

import { WRAPPER_PATH as HOOK_WRAPPER } from "./write-guard.mjs";

const SWARM_HOOK_MARKER = "PreToolUse deny cursor hooks/leaf-guard.mjs";

function removeIfEmptyDir(fs, dir) {
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* best-effort cleanup */ }
}

function isSwarmOnlyShellGrant(config) {
  if (!isObject(config)) return false;
  const keys = Object.keys(config);
  if (keys.length !== 1 || keys[0] !== "permissions") return false;
  const p = config.permissions;
  if (!isObject(p)) return false;
  const pKeys = Object.keys(p).sort();
  if (pKeys.length !== 2 || pKeys[0] !== "allow" || pKeys[1] !== "deny") return false;
  return Array.isArray(p.allow) && p.allow.length === 1 && p.allow[0] === "Shell(*)"
    && Array.isArray(p.deny) && p.deny.length === 0;
}

// Cursor leaves never load the plugin's hooks.json, so the leaf guard reaches them
// through `<tree>/.cursor/hooks.json`. Written before spawn; the returned restore puts
// back the exact prior bytes (or removes what swarm created) before collect.
// If a prior crashed run left swarm's own file behind, strip/remove it rather than
// snapshotting the dirty file as `original` (which loops into UNCOMMITTED_WORK).
export function installCursorHooks(tree, { fs = nodeFs, wrapper = HOOK_WRAPPER, platform = process.platform } = {}) {
  const dir = join(tree, ".cursor");
  const file = join(dir, "hooks.json");
  const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
  let config = { version: 1, hooks: {} };
  if (original) {
    try { config = JSON.parse(original.toString("utf8")); } catch { /* unreadable: replaced, then restored */ }
  }
  const hooks = config.hooks && typeof config.hooks === "object" ? config.hooks : {};
  const existing = Array.isArray(hooks.beforeShellExecution) ? hooks.beforeShellExecution : [];
  const userExisting = existing.filter((e) => !(typeof e?.command === "string" && e.command.includes(SWARM_HOOK_MARKER)));
  const hadStaleSwarm = userExisting.length !== existing.length;
  const otherHooks = Object.keys(hooks).filter((k) => k !== "beforeShellExecution" && Array.isArray(hooks[k]) && hooks[k].length > 0);
  const restoreTarget = !original ? null
    : hadStaleSwarm && userExisting.length === 0 && otherHooks.length === 0 ? null
    : hadStaleSwarm ? Buffer.from(JSON.stringify({ ...config, hooks: { ...hooks, beforeShellExecution: userExisting } }, null, 2))
    : original;
  // Cursor runs Windows hooks under PowerShell, which rejects a bare quoted path as a
  // string literal; the call operator invokes the wrapper.
  const call = platform === "win32" ? "& " : "";
  const command = `${call}"${wrapper.replace(/\\/g, "/")}" ${SWARM_HOOK_MARKER}`;
  const merged = { ...config, version: config.version ?? 1, hooks: { ...hooks, beforeShellExecution: [...userExisting, { command }] } };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(merged, null, 2));
  return () => {
    if (restoreTarget) return fs.writeFileSync(file, restoreTarget);
    fs.rmSync(file, { force: true });
    removeIfEmptyDir(fs, dir);
  };
}

// Cursor reads `<tree>/.cursor/cli.json` for project permissions. Swarm grants Shell(*)
// there so a leaf can run any program (the global ~/.cursor/cli-config.json deny list
// still applies). Same write-then-restore contract as the hooks file.
export function installCursorShellGrant(tree, { fs = nodeFs } = {}) {
  const dir = join(tree, ".cursor");
  const file = join(dir, "cli.json");
  const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
  let config = {};
  if (original) {
    try { config = JSON.parse(original.toString("utf8")); } catch { /* unreadable: replaced, then restored */ }
  }
  if (!isObject(config)) config = {};
  const restoreTarget = !original || isSwarmOnlyShellGrant(config) ? null : original;
  const permissions = isObject(config.permissions) ? config.permissions : {};
  const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
  const deny = Array.isArray(permissions.deny) ? permissions.deny : [];
  const merged = {
    ...config,
    permissions: { ...permissions, allow: [...allow.filter((entry) => entry !== "Shell(*)"), "Shell(*)"], deny },
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(merged, null, 2));
  return () => {
    if (restoreTarget) return fs.writeFileSync(file, restoreTarget);
    fs.rmSync(file, { force: true });
    removeIfEmptyDir(fs, dir);
  };
}

// Both files live in `<tree>/.cursor/`; restore in reverse so the installer that created
// the directory is the one that removes it, never the other's file.
export function installCursorTreeConfig(tree, options = {}) {
  const restores = [installCursorHooks(tree, options), installCursorShellGrant(tree, { fs: options.fs })];
  return () => { for (const restore of [...restores].reverse()) restore(); };
}

// The included Grok / Composer set; -fast, 500k, auto and
// third-party rows are never seated, so the catalog is filtered by this list.
const INCLUDED_IDS = [
  "composer-2.5",
  ...["low", "medium", "high"].map((e) => `cursor-grok-4.5-${e}`),
  ...["low", "medium", "high", "xhigh"].map((e) => `cursor-grok-4.6-${e}`),
  ...["low", "medium", "high", "xhigh"].map((e) => `grok-4.7-${e}`),
];

/** `agent models` text -> the included ids, in catalog order, de-duplicated. */
export function parseModels(text) {
  const included = new Set(INCLUDED_IDS);
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const id = /^(\S+) - /.exec(line.trim())?.[1];
    if (id && included.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

// Mirrors cursor-agent.ps1: `YYYY.M.D[-HH-MM-SS]-<hex>`, newest date (then time) wins.
const VERSION_RE = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d{2})-(\d{2})-(\d{2}))?-[a-f0-9]+$/;
function versionKey(name) {
  const m = VERSION_RE.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0));
  return ((((y * 100 + mo) * 100 + d) * 100 + h) * 100 + mi) * 100 + s;
}

/** The newest installed version's bundled node + `index.js`; never the agent.cmd, PowerShell or bash launcher.
 *  Windows installs under LOCALAPPDATA; Linux under XDG_DATA_HOME (default ~/.local/share). */
export function resolveCursorExecutable({ localAppData = process.env.LOCALAPPDATA, dataHome, platform = process.platform, fs = nodeFs } = {}) {
  const windows = platform === "win32";
  if (windows && !localAppData) {
    throw new Error("Cursor agent not found: LOCALAPPDATA is unset — install the Cursor Agent CLI (https://cursor.com/install)");
  }
  const base = windows ? localAppData : dataHome ?? (process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"));
  const nodeName = windows ? "node.exe" : "node";
  const versions = join(base, "cursor-agent", "versions");
  let names = [];
  try { names = fs.readdirSync(versions); } catch { /* reported below */ }
  const newest = names
    .map((name) => ({ name, key: versionKey(name) }))
    .filter((v) => v.key !== null && fs.existsSync(join(versions, v.name, nodeName)))
    .sort((a, b) => b.key - a.key)[0];
  if (!newest) {
    throw new Error(`Cursor agent not found under ${versions} — install the Cursor Agent CLI (https://cursor.com/install)`);
  }
  return { node: join(versions, newest.name, nodeName), script: join(versions, newest.name, "index.js") };
}

/** argv after the executable. `--mode ask`, --force, --yolo, -f, -w and
 *  --stream-partial-output are deliberately absent (plan: not a write boundary / duplicate flushes). */
export function buildCursorArgs(task, { tree, sessionId, prompt } = {}) {
  const args = ["-p", String(prompt ?? task.prompt ?? ""), "--output-format", "stream-json", "--model", task.model];
  args.push("--workspace", tree ?? task.cwd, "--trust");
  if (sessionId) args.push("--resume", sessionId);
  return args;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Contracts the CLI cannot express fail closed, each naming its reason. null when fine. */
export function validateCursorTask(task, { _readFileSync = nodeFs.readFileSync, _home = homedir() } = {}) {
  const problems = [];
  if (typeof task?.model !== "string" || !task.model.trim()) problems.push("Cursor tasks require a non-empty model");
  const off = task?.mcpOff ?? task?.mcp?.off ?? [];
  if (off.length) {
    const repo = task.checkoutToplevel || task.originalCwd || task.cwd;
    for (const file of [join(_home, ".cursor", "mcp.json"), ...(repo ? [join(repo, ".cursor", "mcp.json")] : [])]) {
      try {
        const config = JSON.parse(_readFileSync(file, "utf8"));
        if (!isObject(config) || (config.mcpServers !== undefined && !isObject(config.mcpServers))) throw new Error("invalid mcpServers");
        const overlap = off.filter((name) => Object.hasOwn(config.mcpServers || {}, name));
        if (overlap.length) problems.push(`Cursor cannot switch MCP off: ${overlap.join(", ")} present in ${file}`);
      } catch (error) {
        if (error.code !== "ENOENT") problems.push(`Cannot read Cursor MCP config ${file}: ${error.message}`);
      }
    }
  }
  if (task?.settings !== undefined) problems.push("Cursor has no per-leaf settings flag — remove settings");
  const tree = task?.cwd && task?.originalCwd && task?.checkoutToplevel
    ? resolve(task.cwd, relative(task.originalCwd, task.checkoutToplevel)) : task?.cwd;
  const allowedRoots = [tree, task?.outputDir].filter((root) => typeof root === "string" && root);
  if (Array.isArray(task?.writeRoots) && task.writeRoots.some((root) => root?.kind !== "directory" || typeof root.path !== "string" || !allowedRoots.some((allowed) => normalizeForCompare(root.path) === normalizeForCompare(allowed)))) {
    problems.push("Cursor cannot confine writes to typed roots — it writes anywhere in the tree; remove writeRoots");
  }
  if (task?.effort !== undefined) problems.push("Cursor takes effort in the model id (e.g. grok-4.7-high) — remove effort");
  if (task?.contextWindow !== undefined) problems.push("Cursor has no contextWindow control — remove contextWindow");
  // Every Cursor leaf writes, so one aimed at the live checkout (no scheduler tree) is refused.
  if (task?.originalCwd && task.cwd && !task.worktreeName &&
      normalizeForCompare(task.cwd) === normalizeForCompare(task.originalCwd)) {
    problems.push("Cursor leaves always write, so they need a scheduler tree — it cannot run in the live checkout");
  }
  return problems.length ? problems.join("; ") : null;
}

// One line for the `run` preview: the global allowlist plus the per-leaf grant.
// Cursor's allowlist is the only control (swarm never passes --force); swarm grants
// Shell(*) in `<tree>/.cursor/cli.json`, while the global deny list still applies.
const NO_SHELL_ALLOW = "cursor shell: no Shell(…) allow in ~/.cursor/cli-config.json — swarm grants Shell(*) to each leaf; the global deny list still applies";

export function cursorShellAllowLine({ home = homedir(), readFileSync = nodeFs.readFileSync } = {}) {
  const file = join(home, ".cursor", "cli-config.json");
  let allow;
  try {
    allow = JSON.parse(readFileSync(file, "utf8"))?.permissions?.allow;
  } catch {
    return NO_SHELL_ALLOW;
  }
  const shells = Array.isArray(allow) ? allow.filter((entry) => typeof entry === "string" && /^Shell\(/.test(entry)) : [];
  if (!shells.length) return NO_SHELL_ALLOW;
  return `cursor shell: allows ${shells.join(", ")} — swarm grants Shell(*) to each leaf in its tree's .cursor/cli.json; the ~/.cursor/cli-config.json deny list still applies`;
}

// Names each program and one example command: the leaf already holds Shell(*), so
// only an effective deny rule can have refused them.
function shellRefusedMessage(refused) {
  const programs = refused.map((entry) => entry.program);
  const example = String(refused[0]?.command ?? "").slice(0, 120);
  return `Cursor refused shell programs that never ran: ${programs.join(", ")} — the leaf already holds Shell(*), so check the effective Cursor deny rules for ${programs.length === 1 ? "this command" : "these commands"}${example ? ` (e.g. refused: "${example}")` : ""}`;
}

function streamErrored(stdout) {
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "result" && ev.is_error === true) return true;
    } catch { /* not an event line */ }
  }
  return false;
}

/** Non-zero exit (or an in-stream error result) -> { kind, message }; null for a clean exit. */
export function classifyCursorExit({ code, stdout = "", stderr = "" } = {}) {
  const err = String(stderr || "");
  if (err.trimStart().startsWith("Cannot use this model:")) {
    // The catalog after the first line is noise, not the answer.
    return { kind: "unknown-model", message: err.trim().split(/\r?\n/)[0].replace(/ Available models:.*$/, "") };
  }
  if (err.includes("Workspace Trust Required")) {
    return { kind: "trust", message: "Cursor Workspace Trust Required — the runner passes --trust; the workspace path may be wrong" };
  }
  if (/Authentication required|not logged in/i.test(err)) {
    return { kind: "login", message: "Cursor is not logged in — run `agent login` (or set CURSOR_API_KEY)" };
  }
  if (code !== 0 && /EPERM:.*rename.*cli-config\.json/i.test(err)) {
    const tail = err.trim().split(/\r?\n/)[0] || "";
    return { kind: "transient-startup", message: `Cursor agent exited with code ${code}: ${tail}` };
  }
  if (code === 0 && !streamErrored(stdout)) return null;
  const text = `${err}\n${stdout}`;
  const line = (re) => text.split(/\r?\n/).find((l) => re.test(l))?.trim().slice(0, 300) || `Cursor agent exited with code ${code}`;
  if (matchQuota(text, { patterns: [], provider: "cursor" })) return { kind: "quota", message: line(/usage.?limit/i) };
  if (matchRateLimit(text, { provider: "cursor" })) return { kind: "rate-limited", message: line(/rate.?limit|resource_exhausted|429/i) };
  const tail = err.trim().split(/\r?\n/)[0] || "";
  return {
    kind: "runner",
    message: code === 0 ? "Cursor result reported is_error" : `Cursor agent exited with code ${code}${tail ? `: ${tail}` : ""}`,
  };
}

function runAgent(exe, args, env) {
  return new Promise((resolve) => {
    execFile(exe.node, [exe.script, ...args], { env, timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
  });
}

/** Cursor discovery: resolves the binary, reads `models`; a login failure names `agent login`. */
export async function discoverCursorModels(config = {}, { localAppData, fs, run = runAgent, env = process.env } = {}) {
  const exe = resolveCursorExecutable({ localAppData: localAppData ?? env.LOCALAPPDATA, fs });
  const cfg = providerConfig(config, "cursor");
  const out = await run(exe, ["models"], { ...env, ...(cfg.env || {}) });
  if (out.code !== 0) {
    throw new Error(`Cursor models failed (exit ${out.code}) — run \`agent login\` (or set CURSOR_API_KEY): ${String(out.stderr || "").trim().split(/\r?\n/)[0]}`);
  }
  const ids = parseModels(out.stdout);
  if (!ids.length) throw new Error("Cursor models listed no included Grok or Composer ids — run `agent login` or update the CLI");
  return ids.map((model) => ({ provider: "cursor", model, runner: "cursor" }));
}

function cursorRunner(options = {}) {
  return {
    id: "cursor",
    canEditFiles: () => true,
    buildInvocation(task, prompt, context = {}) {
      const cfg = providerConfig(context.config || {}, "cursor");
      const exe = options.executable || resolveCursorExecutable({ localAppData: options.localAppData, fs: options.fs });
      const argv = buildCursorArgs(task, { tree: task.cwd, sessionId: task.resume || task.sessionId, prompt });
      // Cursor otherwise selects Git Bash to execute its Windows PowerShell hooks.
      const shellEnv = (options.platform ?? process.platform) === "win32" ? { SHELL: undefined, MSYSTEM: undefined } : {};
      return {
        argv: [exe.node, exe.script, ...argv],
        env: { ...(cfg.env || {}), ...shellEnv },
        prepare: (tree) => installCursorTreeConfig(tree, { platform: options.platform ?? process.platform }),
      };
    },
    classifyExit(exit = {}, parsed = {}, task = {}, streams = {}) {
      const code = exit?.code ?? exit?.status ?? exit;
      const failure = classifyCursorExit({ code, stdout: streams.stdout ?? exit?.stdout, stderr: streams.stderr ?? exit?.stderr });
      const answer = String(parsed?.output ?? "");
      let error = failure
        ? { code: failure.kind, message: failure.message }
        : parsed?.error ? { code: "runner", message: String(parsed.error.message ?? parsed.error) }
        : !answer ? { code: "no-final-message", message: "Cursor run ended without a final assistant message" } : undefined;
      // A leaf that recovered from an earlier shell refusal and delivered a complete final
      // answer succeeds (matching Claude, Codex, and Antigravity). Only promote a missing-answer
      // finish to `shell-refused` so real runner failures (quota, login, …) still win.
      if (error?.code === "no-final-message" && parsed?.shellRefused?.length) {
        error = { code: "shell-refused", message: shellRefusedMessage(parsed.shellRefused) };
      }
      return runResult({
        provider: "cursor",
        model: task.model || "cursor",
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

// Only a LIVE 100% blocks: a cached or stale reading may describe a window that
// has since reset (as Ollama's does). Tasks with a fallbackModel are exempt, as for Codex.
// `readUsage` is injected by the wiring that owns the cookie file; absent, dispatch proceeds.
export async function cursorPreflight(readUsage, context = {}) {
  if (!readUsage) return { ok: true };
  const usage = await readUsage(context);
  const pool = usage?.pool;
  if (!(pool?.percentUsed >= 100)) return { ok: true, usage };
  const blocked = (context.tasks || []).filter((task) => !task.fallbackModel);
  if (!blocked.length) return { ok: true, usage };
  if (pool.provenance === "live") {
    return {
      ok: false,
      usage,
      error: `Cursor usage is exhausted — ${blocked.map((task) => task.id).join(", ")} cannot dispatch. Add fallbackModel or re-run after reset.`,
    };
  }
  context.io?.stdout?.(`⚠ Cursor usage reads exhausted on a ${pool.provenance} reading — dispatching anyway`);
  return { ok: true, usage };
}

// Default reader: banked through usage-cache, and each LIVE reading also feeds the
// meter's history. Like Codex, it fetches only when the caller opted in (swarm usage,
// preflight) — a plain roster read never reaches for the network. Lazy imports keep
// cost.mjs out of this module's load graph.
async function readCursorPool(context = {}) {
  if (context.usageOptIn !== true) return null;
  const { getCursorUsage } = await import("./cursor-usage.mjs");
  return getCursorUsage({ env: context.env, fetch: context.fetch, force: context.force });
}

export function createCursorProviderAdapter(options = {}) {
  const readUsage = options.readUsage ?? readCursorPool;
  return {
    id: "cursor",
    runnerId: "cursor",
    effortInModelId: true,
    runner: cursorRunner(options),
    enabled: (config) => providerConfig(config, "cursor").enabled === true,
    validateTask(task, context = {}) {
      const problems = [];
      const problem = validateCursorTask(task, options);
      if (problem) problems.push(...problem.split("; "));
      if (context.config && !providerConfig(context.config, "cursor").enabled) problems.push("Cursor provider is disabled");
      return problems;
    },
    capabilities: {
      discoverModels: (context = {}) => discoverCursorModels(context.config || {}, { ...options, ...context }),
      readUsage,
      preflight: (context = {}) => cursorPreflight(readUsage, { ...context, usageOptIn: true }),
    },
  };
}

export const defaultCursorProviderAdapter = createCursorProviderAdapter();
export const cursorProvider = defaultCursorProviderAdapter;
