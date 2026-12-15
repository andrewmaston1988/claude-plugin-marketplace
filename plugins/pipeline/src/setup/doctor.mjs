import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadPipelineConfig } from "../pipeline-config.mjs";
import { resolvePlansDir, PLANS_DIR_KEYS } from "../plans-resolver.mjs";
import { connectUnified, close, dbPathUnified } from "../db/connection.mjs";
import { projectList } from "../db/projects.mjs";
import { readState, pidAlive } from "../orchestrator/state-file.mjs";
import { findClaudeSlackPlugin } from "../locators/claude-slack.mjs";
import { resolveTemplate, resolveHookFirstToken, featureWorktreePath, unresolvedPlaceholders } from "../worktree-paths.mjs";
import { spawnSync } from "node:child_process";
import { findUnknownTemplateVars } from "../governor/env-contract.mjs";

const execFileAsync = promisify(execFile);

export function _pathResolutionChecks(cfg, projects, paths) {
  const out = [];
  const cd = paths.configDir;
  const _global = (raw) => raw
    ? resolveTemplate(raw, {}, { resolveBase: cd, configDir: cd })
    : null;
  out.push({ key: "notifications.fallback_dir",  raw: cfg.notifications?.fallback_dir,  resolved: _global(cfg.notifications?.fallback_dir) ?? join(paths.stateDir, "notifications"), warn: false });
  out.push({ key: "session_templates_dir",       raw: cfg.session_templates_dir,        resolved: _global(cfg.session_templates_dir) ?? "(bundled)", warn: cfg.session_templates_dir ? !existsSync(_global(cfg.session_templates_dir)) : false });
  out.push({ key: "hooks.on_notification",       raw: cfg.hooks?.on_notification,       resolved: resolveHookFirstToken(cfg.hooks?.on_notification, cd) ?? "(unset)", warn: false });
  out.push({ key: "hooks.on_merge_ready",        raw: cfg.hooks?.on_merge_ready,        resolved: resolveHookFirstToken(cfg.hooks?.on_merge_ready,  cd) ?? "(unset)", warn: false });
  out.push({ key: "hooks.on_merge",              raw: cfg.hooks?.on_merge,              resolved: resolveHookFirstToken(cfg.hooks?.on_merge,        cd) ?? "(unset)", warn: false });
  out.push({ key: "hooks.merge_check",           raw: cfg.hooks?.merge_check,           resolved: resolveHookFirstToken(cfg.hooks?.merge_check,     cd) ?? "(unset)", warn: false });
  out.push({ key: "governor.template_path",      raw: cfg.governor?.template_path,      resolved: _global(cfg.governor?.template_path) ?? "(bundled)", warn: cfg.governor?.template_path ? !existsSync(_global(cfg.governor.template_path)) : false });

  for (const p of projects ?? []) {
    const _proj = (raw) => raw
      ? resolveTemplate(raw, {
          root:             p.root_path,
          root_parent:      dirname(p.root_path),
          root_grandparent: dirname(dirname(p.root_path)),
          project:          p.name,
        }, { resolveBase: p.root_path, configDir: cd })
      : null;
    const plansResolved = resolvePlansDir({
      project:         p.name,
      projectRoot:     p.root_path,
      projectPlansDir: p.plans_dir,
      _config:         cfg,
    });
    // The check that would have caught a {codeRoot} template: a plansDir that still holds a
    // placeholder, or names a directory that is not there, is a config error — not a row to
    // print green.
    const plansPath = plansResolved ?? join(p.root_path, "plans");
    out.push({
      key:      `[${p.name}] plansDir`,
      raw:      p.plans_dir ?? cfg.plansDir,
      resolved: plansPath,
      warn:     unresolvedPlaceholders(plansPath, PLANS_DIR_KEYS).length > 0 || !existsSync(plansPath),
    });
    out.push({ key: `[${p.name}] governor.reports_dir`, raw: cfg.governor?.reports_dir, resolved: _proj(cfg.governor?.reports_dir) ?? join(p.root_path, "reports"), warn: false });
    out.push({ key: `[${p.name}] governor.session_dir`, raw: cfg.governor?.session_dir, resolved: _proj(cfg.governor?.session_dir) ?? join(p.root_path, "sessions"), warn: false });
    out.push({ key: `[${p.name}] governor.log_dir`,     raw: cfg.governor?.log_dir,     resolved: _proj(cfg.governor?.log_dir)     ?? join(p.root_path, "logs"), warn: false });
  }
  return out;
}

// Run the doctor checks and return a results array. Each result:
//   { label, ok: boolean, warn: boolean, detail: string }
// `ok=true, warn=false` → ✓; `ok=false, warn=true` → ⚠; `ok=false, warn=false` → ✗.
//
// Injection seams for testability:
//   paths       — required: { stateDir, dataDir, ... } shape from src/paths.mjs
//   configPath  — override ~/.pipeline/config.json
//   timeout     — claude CLI probe timeout (default 5000ms)
//   db          — pre-opened unified DB handle (otherwise opened internally)
export async function runDoctor({ paths, configPath, timeout = 5000, db: injectedDb } = {}) {
  if (!paths) throw new Error("runDoctor: paths is required");
  const cfgPath = configPath || join(homedir(), ".pipeline", "config.json");

  const results = [];
  const push = (label, ok, warn, detail) => results.push({ label, ok, warn, detail });

  // 1. Node.js ≥ 22
  const nodeVersion = process.versions.node;
  const nodeMajor   = parseInt(nodeVersion.split(".")[0], 10);
  push(
    "Node.js ≥ 22",
    nodeMajor >= 22, false,
    nodeMajor >= 22 ? `v${nodeVersion}` : `v${nodeVersion} (need ≥22)`
  );

  // 2. claude CLI
  try {
    const { stdout } = await execFileAsync("claude", ["--version"], { timeout });
    push("claude CLI", true, false, stdout.trim() || "ok");
  } catch (e) {
    push("claude CLI", false, false, e.message || "not found");
  }

  // 3. pipeline state dir
  try {
    mkdirSync(paths.stateDir, { recursive: true });
    push("pipeline state dir", true, false, paths.stateDir);
  } catch (e) {
    push("pipeline state dir", false, false, e.message || paths.stateDir);
  }

  // 4. pipeline data dir
  try {
    mkdirSync(paths.dataDir, { recursive: true });
    push("pipeline data dir", true, false, paths.dataDir);
  } catch (e) {
    push("pipeline data dir", false, false, e.message || paths.dataDir);
  }

  // 5. pipeline DB readable (warn if absent — legit fresh install)
  const dbFile = dbPathUnified(paths);
  let db = injectedDb || null;
  let weOpenedDb = false;
  if (!existsSync(dbFile) && !db) {
    push("pipeline DB readable", false, true, `${dbFile} (absent — fresh install)`);
  } else {
    try {
      if (!db) {
        db = connectUnified(paths);
        weOpenedDb = true;
      }
      db.prepare("SELECT 1").get();
      push("pipeline DB readable", true, false, dbFile);
    } catch (e) {
      push("pipeline DB readable", false, false, `${dbFile} (${e.message || "open failed"})`);
      db = null;
    }
  }

  // 6. config.json parseable (warn if absent — defaults apply)
  if (!existsSync(cfgPath)) {
    push("config.json parseable", false, true, `${cfgPath} (absent — defaults apply)`);
  } else {
    try {
      JSON.parse(readFileSync(cfgPath, "utf8"));
      push("config.json parseable", true, false, cfgPath);
    } catch (e) {
      push("config.json parseable", false, false, `${cfgPath} (malformed: ${e.message})`);
    }
  }

  // The remaining notification checks use the resolved config (with defaults
  // filled in) so they reflect what the runtime would actually see.
  const resolved          = loadPipelineConfig(cfgPath);
  // Backward-compat: pre-rename key was `slack_channel`. Prefer new
  // `governance_channel`; fall back to legacy key for existing configs.
  const governanceChannel = resolved.notifications?.governance_channel
                         ?? resolved.notifications?.slack_channel
                         ?? null;
  const pipelineChannel   = resolved.notifications?.pipeline_channel ?? null;
  const effectivePipelineChannel = pipelineChannel || governanceChannel;
  const onNotification    = resolved.hooks?.on_notification ?? resolved.notifications?.on_write ?? null;

  // 7a. Governance / general channel (warn if null — common and intentional)
  if (governanceChannel) {
    push("Governance channel set", true, false, governanceChannel);
  } else {
    push("Governance channel set", false, true, "null — reports / general notifications disabled");
  }
  // 7b. Pipeline-events channel (separate from governance)
  if (pipelineChannel) {
    push("Pipeline channel set", true, false, `${pipelineChannel} (separate from governance)`);
  } else if (governanceChannel) {
    push("Pipeline channel set", false, true, `null — pipeline events fall back to '${governanceChannel}'`);
  } else {
    push("Pipeline channel set", false, true, "null — pipeline events disabled");
  }
  // 7c. on_notification hook (the actual forwarder) — must be set for any Slack post to happen
  if (onNotification) {
    if (existsSync(onNotification)) {
      push("hooks.on_notification", true, false, onNotification);
    } else {
      push("hooks.on_notification", false, true, `set but file missing: ${onNotification}`);
    }
  } else if (effectivePipelineChannel || governanceChannel) {
    push("hooks.on_notification", false, true,
      "unset — pipeline writes envelope JSON only; nothing forwards to Slack. Re-run setup to wire claude-slack.");
  } else {
    push("hooks.on_notification", false, true, "unset — no channels configured (skipping)");
  }

  // 8. claude-slack plugin — uses the shared locator (env > cache > PATH).
  // The env-var contract is "use this specifically" — if it's set but missing,
  // we warn rather than silently fall back to cache.
  if (!governanceChannel) {
    push("claude-slack-plugin", false, true, "skipped — no Slack channel configured");
  } else if (process.env.CLAUDE_SLACK_PLUGIN && !existsSync(process.env.CLAUDE_SLACK_PLUGIN)) {
    push("claude-slack-plugin", false, true, `CLAUDE_SLACK_PLUGIN=${process.env.CLAUDE_SLACK_PLUGIN} (file missing)`);
  } else {
    const found = findClaudeSlackPlugin();
    if (found.path) {
      push("claude-slack-plugin", true, false, `${found.path} (source=${found.source})`);
    } else {
      push("claude-slack-plugin", false, true, "not found — Slack notifications will silently no-op");
    }
  }

  // 8b. pipeline-home — resolved configDir for this platform. Informational;
  // warn (not fail) if the implicit default doesn't exist (fresh install).
  {
    const home = paths.configDir;
    if (existsSync(home)) {
      push("pipeline-home", true, false, home);
    } else {
      push("pipeline-home", false, true, `${home} (absent — likely fresh install)`);
    }
  }

  // 9. orchestrator not already running (warn if running — informational)
  const state = readState();
  if (state?.status === "running" && state.pid && pidAlive(state.pid)) {
    push("orchestrator not running", false, true, `already running (PID ${state.pid}, since ${state.started_at || "?"})`);
  } else {
    push("orchestrator not running", true, false, state ? "stale state file" : "no state file");
  }

  // 10. at least one project registered (warn if zero — orchestrator would idle)
  let projects = [];
  if (db) {
    try {
      projects = projectList(db) || [];
    } catch {
      projects = [];
    }
  }
  if (projects.length > 0) {
    push("at least one project", true, false, `${projects.length} registered`);
  } else {
    push("at least one project", false, true, "0 registered — `pipeline project-add <name> <path>`");
  }

  // 11. registered project paths exist (fail if any missing)
  if (projects.length === 0) {
    push("registered project paths", true, false, "(no projects to check)");
  } else {
    const missing = [];
    for (const p of projects) {
      if (!existsSync(p.root_path)) {
        missing.push(`${p.name} → ${p.root_path} (not found)`);
      } else if (!existsSync(join(p.root_path, ".git"))) {
        missing.push(`${p.name} → ${p.root_path} (not a git repo)`);
      }
    }
    if (missing.length === 0) {
      push("registered project paths", true, false, `${projects.length} verified`);
    } else {
      push("registered project paths", false, false, missing.join("; "));
    }
  }

  // 12. path-resolution-consistency — for every config-driven path key,
  // print raw config value + resolved path. Warn when a key resolves to a
  // non-existent file/dir where existence is expected. Runs after `projects`
  // is populated so per-project keys can be exercised against each registry row.
  {
    const checks = _pathResolutionChecks(resolved, projects, paths);
    const failed = checks.filter(c => c.warn);
    const detail = checks.map(c =>
      `${c.key}=${c.raw == null ? "(default)" : JSON.stringify(c.raw)} → ${c.resolved}${c.warn ? " ⚠ missing" : ""}`
    ).join("; ");
    push(
      "path-resolution-consistency",
      failed.length === 0, failed.length > 0,
      detail || "(no keys to check)"
    );
  }

  // 13. worktree-layout-stale — phase 3b warns when on-disk worktrees don't
  // match the resolved feature template, so the operator knows to clean up.
  if (projects.length === 0) {
    push("worktree-layout-stale", true, false, "(no projects to check)");
  } else {
    const stale = [];
    for (const p of projects) {
      if (!existsSync(join(p.root_path, ".git"))) continue;
      let listed;
      try {
        const r = spawnSync("git", ["-C", p.root_path, "worktree", "list", "--porcelain"],
          { encoding: "utf8", windowsHide: true, timeout: 5000 });
        if (r.status !== 0) continue;
        listed = r.stdout;
      } catch { continue; }
      const paths = [];
      for (const line of listed.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) paths.push(line.slice("worktree ".length).trim());
      }
      for (const wtPath of paths) {
        if (!wtPath || wtPath === p.root_path) continue;
        // Use the basename as a candidate feature to compute the canonical path.
        const feature = wtPath.split(/[\\/]/).filter(Boolean).pop();
        const expected = featureWorktreePath({
          project: p.name, projectRoot: p.root_path, feature, _config: resolved,
        });
        const norm = (s) => String(s || "").replace(/\\/g, "/").replace(/\/$/, "");
        if (norm(wtPath) !== norm(expected)) {
          stale.push(`${p.name}: ${wtPath} (run \`git -C "${p.root_path}" worktree remove "${wtPath}"\`)`);
        }
      }
    }
    if (stale.length === 0) {
      push("worktree-layout-stale", true, false, "no stale worktrees");
    } else {
      push("worktree-layout-stale", false, true, stale.join("; "));
    }
  }

  // 14. web-port-conflict — warn if a process is bound on the configured
  // web.port and it does NOT look like our own dashboard server.
  {
    const cfgPort = resolved?.web?.port ?? 8765;
    const verdict = detectPortOccupant({ port: cfgPort });
    if (!verdict.inUse) {
      push("web-port-conflict", true, false, `port ${cfgPort} is free`);
    } else if (verdict.ours) {
      push("web-port-conflict", true, false, `port ${cfgPort} in use by dashboard (expected)`);
    } else {
      push("web-port-conflict", false, true,
        `port ${cfgPort} (cfg.web.port) appears to be occupied by another process — ` +
        `set a different port in ~/.pipeline/config.json or pass --port to dashboard web`
      );
    }
  }

  // 15. governor-env-contract — when the governor is enabled, confirm the
  // template references only placeholders/vars that the spawn contract provides.
  if (resolved?.governor?.enabled) {
    // Use the runtime's resolveTemplate so the doctor and the spawn path agree
    // on path resolution (supports {root}, {project}, {root_parent}, {config_dir}
    // and tilde expansion). resolveBase = configDir so relative paths land in
    // the user's pipeline config dir, matching the spawn path.
    const cfgDir = dirname(cfgPath);
    const templatePath = resolved.governor.template_path
      ? resolveTemplate(resolved.governor.template_path, {}, {
          resolveBase: cfgDir, configDir: cfgDir,
        })
      : null;
    // Read whichever template will be used (custom or bundled path from governor.mjs).
    const bundledPath = join(fileURLToPath(new URL("../../templates/governor-session.md", import.meta.url)));
    const tplPath = (templatePath && existsSync(templatePath)) ? templatePath : bundledPath;
    let unknown = [];
    if (existsSync(tplPath)) {
      const tplContent = readFileSync(tplPath, "utf8");
      unknown = findUnknownTemplateVars(tplContent);
    }
    if (unknown.length === 0) {
      push("governor-env-contract", true, false, "all template $VAR refs are in spawn contract");
    } else {
      push("governor-env-contract", false, true,
        `template references vars not in spawn contract: ${unknown.join(", ")} — ` +
        "add them to governor.mjs spawn env or remove the references"
      );
    }
  } else {
    push("governor-env-contract", true, false, "governor disabled — skipped");
  }

  // 16. concurrency-scope — informational: what scope the orchestrator enforces.
  {
    const scope = resolved?.orch?.concurrency_scope ?? "feature";
    push("concurrency-scope", true, false, `Concurrency scope: ${scope}`);
  }

  // 16b. max-concurrent — informational: global session cap.
  {
    const cap = resolved?.orch?.max_concurrent ?? 3;
    push("max-concurrent", true, false, `Max concurrent: ${cap}`);
  }

  // 17. zombie-rows: stage=done without merge, orphan branches, stuck merge-ready
  if (db) {
    try {
      const { runDoctorChecks } = await import("../doctor/index.mjs");
      const zombieResults = await runDoctorChecks({ db, paths });
      results.push(...zombieResults);
    } catch (e) {
      push("zombie-rows-check", false, true, `check failed: ${e.message || "unknown error"}`);
    }
  } else {
    push("zombie-rows-check", true, false, "(skipped — no pipeline DB)");
  }

  if (weOpenedDb && db) {
    try { close(db); } catch {}
  }

  return results;
}

// --- web-port-conflict helpers -------------------------------------------------
//
// On Linux/macOS, `ss -tlnp` / `lsof` include the process name in their output
// and the "is this our server?" heuristic is a simple regex. On Windows,
// `netstat -ano` returns only PIDs — we have to round-trip through `tasklist`
// (PID → image name) and, for `node.exe` candidates, a command-line probe
// to read the executable args before we can decide. `wmic` is the legacy probe
// but is deprecated/removed on Windows 11+ and Server 2022+; `Get-CimInstance`
// is the modern equivalent. The probe tries Get-CimInstance first, falls back
// to wmic, and finally to a PID-only tasklist (no command line → "unknown")
// so the doctor still runs even on hosts where both WMI tools are absent.
// The functions below are split out so they can be unit-tested with synthetic
// `spawnSync` output.

const DEFAULT_RUNNER = (cmd, args, opts) => spawnSync(cmd, args, opts);

/** Extract listener PIDs from a `netstat -ano` LISTEN block. */
export function parseNetstatPids(stdout, port) {
  if (!stdout || !port) return [];
  const needle = `:${port} `;
  const pids = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes(needle)) continue;
    const trimmed = line.trim();
    if (!/LISTENING/i.test(trimmed)) continue;
    const tokens = trimmed.split(/\s+/);
    const pid = tokens[tokens.length - 1];
    if (/^\d+$/.test(pid)) pids.add(pid);
  }
  return [...pids];
}

/** Build a {pid: imageName} map from `tasklist /FO CSV /NH` output. */
export function parseTasklist(stdout) {
  const map = new Map();
  if (!stdout) return map;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    // CSV row — strip outer quotes, split on '","'
    const cells = line.replace(/^"|"$/g, "").split(/","/);
    if (cells.length < 2) continue;
    const name = cells[0];
    const pid  = cells[1];
    if (/^\d+$/.test(pid) && name) map.set(pid, name);
  }
  return map;
}

/** Extract the command line from `wmic ... get CommandLine` output. */
export function parseWmicCommandLine(stdout) {
  if (!stdout) return "";
  // wmic emits a header line ("CommandLine") then the value, then blanks.
  const lines = stdout.split(/\r?\n/).map(l => l.replace(/\r$/, ""));
  const value = lines.find(l => l && l.trim() !== "CommandLine");
  return (value ?? "").trim();
}

/** Extract the command line from `Get-CimInstance Win32_Process` output. */
export function parseCimCommandLine(stdout) {
  if (!stdout) return "";
  // PowerShell emits one line per object: "ProcessId : 1234  CommandLine : ...".
  // We don't need a structured parse — just grab the value column.
  const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^CommandLine\s*:\s*(.*)$/i);
    if (m) return m[1].trim();
  }
  return "";
}

/**
 * Probe the command line for `pid` on Windows. Tries Get-CimInstance first,
 * then wmic (legacy), then gives up (returns null). Caller treats null as
 * "couldn't read command line — cannot confirm or deny".
 */
function _probeWindowsCommandLine(pid, run) {
  // 1) Get-CimInstance — modern, available on Windows 11+ and PowerShell hosts.
  try {
    const r = run(
      "powershell",
      [
        "-NoProfile", "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" ` +
        `| Select-Object -ExpandProperty CommandLine`,
      ],
      { encoding: "utf8", windowsHide: true, timeout: 3000 },
    );
    if (r?.status === 0) {
      const cmdline = parseCimCommandLine(r.stdout ?? "");
      if (cmdline) return cmdline;
    }
  } catch { /* Get-CimInstance unavailable */ }

  // 2) wmic — deprecated on Windows 11+ and Server 2022+, but still present on
  // older hosts. Kept as a fallback.
  try {
    const r = run(
      "wmic",
      ["process", "where", `ProcessId=${pid}`, "get", "CommandLine"],
      { encoding: "utf8", windowsHide: true, timeout: 3000 },
    );
    if (r?.status === 0) {
      const cmdline = parseWmicCommandLine(r.stdout ?? "");
      if (cmdline) return cmdline;
    }
  } catch { /* wmic may be absent on Server 2022+ */ }

  // 3) Give up — caller treats null as "unknown".
  return null;
}

/**
 * Run the platform-appropriate port probe and decide whether the process bound
 * on `port` looks like our own dashboard server.
 *
 * @param {object}        opts
 * @param {number|string} opts.port   — port to probe
 * @param {Function}      [opts.run]  — spawnSync-compatible runner for tests
 * @returns {{inUse: boolean, ours: boolean}}
 */
export function detectPortOccupant({ port, run = DEFAULT_RUNNER, platform = process.platform } = {}) {
  const result = { inUse: false, ours: false };
  if (!port) return result;

  if (platform === "win32") {
    // 1) netstat — list PIDs bound on the port.
    let pids = [];
    try {
      const r = run(
        "cmd",
        ["/c", `netstat -ano -p TCP 2>nul | findstr ":${port} "`],
        { encoding: "utf8", windowsHide: true, timeout: 3000 }
      );
      if (r?.stdout) pids = parseNetstatPids(r.stdout, port);
    } catch { /* non-fatal */ }
    if (pids.length === 0) return result;
    result.inUse = true;

    // 2) tasklist — PID → image name.
    let pidMap = new Map();
    try {
      const r = run("tasklist", ["/FO", "CSV", "/NH"],
        { encoding: "utf8", windowsHide: true, timeout: 3000 });
      if (r?.stdout) pidMap = parseTasklist(r.stdout);
    } catch { /* non-fatal */ }

    // 3) For every PID whose image is `node.exe`, inspect the command line.
    for (const pid of pids) {
      const image = pidMap.get(pid);
      if (!image) continue;
      if (image.toLowerCase() !== "node.exe") continue;
      const cmdline = _probeWindowsCommandLine(pid, run) ?? "";
      if (cmdline && /pipeline\.mjs/i.test(cmdline)) {
        result.ours = true;
        return result;
      }
    }
    return result;
  }

  // POSIX: ss / lsof already include the process name — the legacy regex
  // heuristic still works on the platforms we ship for.
  try {
    const r = run(
      "bash",
      ["-c", `ss -tlnp 2>/dev/null | grep ':${port} ' || lsof -iTCP:${port} -sTCP:LISTEN -n -P 2>/dev/null | head -2`],
      { encoding: "utf8", windowsHide: true, timeout: 3000 }
    );
    if (r?.stdout && r.stdout.includes(String(port))) {
      result.inUse = true;
      result.ours = /pipeline/i.test(r.stdout);
    }
  } catch { /* non-fatal */ }
  return result;
}

export function printDoctor(results, write = (s) => process.stdout.write(s)) {
  for (const r of results) {
    const icon = r.ok ? "✓" : r.warn ? "⚠" : "✗";
    write(`${icon} ${r.label}: ${r.detail}\n`);
  }
}

// Exit code policy: any hard failure → 1; warns alone → 0.
export function doctorExitCode(results) {
  return results.some(r => !r.ok && !r.warn) ? 1 : 0;
}
