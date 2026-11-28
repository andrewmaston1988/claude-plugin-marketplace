import { readFileSync } from "node:fs";
import { dirname, sep, isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { allowedRootsFor, providerConfig } from "./providers.mjs";
import { defaultProviderRegistry } from "./default-providers.mjs";
import { createRunnerRegistry, defaultRunnerDescriptors } from "./runners.mjs";
import { defaultCodexRunnerAdapter } from "./codex.mjs";
import { cwdAllowed, defaultGovernanceIo } from "./governance.mjs";
import { runnerParserFactories } from "./stream.mjs";

export function createDispatchRegistry({ providerRegistry, runnerRegistry } = {}) {
  const providers = providerRegistry || defaultProviderRegistry();
  return {
    providerRegistry: providers,
    runnerRegistry: runnerRegistry || createRunnerRegistry(defaultRunnerDescriptors({ providerRegistry: providers, overrides: [defaultCodexRunnerAdapter] }), { providerRegistry: providers }),
  };
}

function dispatchCache(task, cfg, options) {
  if (Array.isArray(options?.cache)) return options.cache;
  if (Array.isArray(cfg?.modelCache)) return cfg.modelCache;
  if (Array.isArray(cfg?.models)) return cfg.models;
  return [];
}

function validateDispatchPolicy(task, identity, adapter, cfg, governanceIo) {
  const problems = adapter.validateTask({ ...task, ...identity }, { config: cfg, task });
  if (Array.isArray(problems) && problems.length) {
    throw new Error(`provider '${identity.provider}' rejected task: ${problems.join("; ")}`);
  }
  if (identity.provider === "codex" && task.contextWindow !== undefined) {
    throw new Error('provider \'codex\' rejected task: Codex tasks do not support contextWindow; "1m" is a Claude CLI model-name suffix');
  }
  const { roots, deniedBy } = allowedRootsFor(cfg, identity.provider);
  // Legacy hand-built configs predate canonical provider blocks. Keep their
  // Ollama dispatch byte-compatible, while canonical and Codex configs always
  // opt into the fail-closed root gate. An empty legacy list means "not
  // configured"; an explicit canonical empty list remains fail-closed.
  // This answers WHETHER to gate, from the shape of the config; the helper answers WHAT
  // the roots are. Folding one into the other would change which legacy configs are gated.
  const canonicalBlock = cfg?.providers?.[identity.provider] && typeof cfg.providers[identity.provider] === "object";
  const rootGate = identity.provider === "codex" || canonicalBlock || (Array.isArray(roots) && roots.length > 0);
  const cwd = task.originalCwd || task.cwd;
  // Every provider is gated here, Claude included — the same rule ask.mjs and
  // governance.mjs apply. Gating Claude is defence in depth (normalization's
  // checkGovernance refuses it first), but the layers must not disagree on exemptions.
  if (rootGate) {
    const result = cwd && Array.isArray(roots)
      ? cwdAllowed(cwd, roots, governanceIo)
      : { reason: "outside-roots" };
    if (result.reason === "lookup-failed") {
      const error = new Error(
        "governance: git repo lookup failed for cwd '" + cwd + "' — " + result.error
      );
      error.code = "GOVERNANCE_LOOKUP_FAILED";
      throw error;
    }
    if (result.reason === "outside-roots") {
      throw new Error(
        "governance: provider '" + identity.provider + "' model '" + identity.model + "' cannot dispatch from '" + cwd + "' — " +
        "cwd is not under any " + deniedBy + " entry"
      );
    }
  }
}

// Build the provider-aware invocation + runner/parser identity for one task.
// Pure — no process interaction. The scheduler still consumes only argv/env; a
// caller may drive its stream loop from the returned runner/parser directly.
export function buildDispatch(task, prompt, cfg = {}, options = {}) {
  const { providerRegistry, runnerRegistry } = createDispatchRegistry(options);
  const identity = providerRegistry.resolve(task, {
    cache: dispatchCache(task, cfg, options),
    config: cfg,
  });
  const adapter = providerRegistry.get(identity.provider);
  validateDispatchPolicy(task, identity, adapter, cfg, options._governanceIo ?? defaultGovernanceIo(cfg));
  const provider = { ...identity, runnerId: adapter.runnerId };
  const runner = runnerRegistry.resolve(provider);
  if (typeof runner.buildInvocation !== "function") {
    throw new Error(`runner '${runner.id}' does not provide buildInvocation()`);
  }
  const invocation = runner.buildInvocation(
    { ...task, ...identity }, prompt,
    // schemaPath is the scheduler's strict-copy file — the one flag a runner cannot build itself.
    { config: cfg, provider: identity.provider, schemaPath: options.schemaPath }
  );
  const parser = runner.parser || runner.parserId || runner.id;
  if (!runnerParserFactories.has(String(parser).toLowerCase())) {
    throw new Error(`runner '${runner.id}' has no registered parser '${parser}'`);
  }
  return {
    ...invocation,
    provider: identity.provider,
    model: identity.model,
    runner: runner.id,
    parser,
  };
}

// The runner whose transcript a leaf produces; claude stream-json and codex exec
// transcripts are understood by mustRead, anything else fails closed at validate.
// The provider answers: its `transcriptRunner` when it has one (an Ollama launch
// wrapper that isn't claude names its binary, whose stdout is not ours to read),
// else its `runnerId`. A leaf with no provider names no runner and fails closed.
export function runnerOf(task, cfg, providerRegistry = defaultProviderRegistry()) {
  if (!task?.provider) return "unknown";
  const adapter = providerRegistry.get(task.provider);
  return adapter.transcriptRunner ? adapter.transcriptRunner(task, cfg) : adapter.runnerId;
}

export function transcriptRunner(task, cfg, providerRegistry) {
  return runnerOf(task, cfg, providerRegistry);
}

// ── Windows spawn resolution ──────────────────────────────────────────────────
// Node's spawn() rejects .bat/.cmd directly (EINVAL), and shell:true would let
// cmd.exe re-parse the args — mangling any prompt containing quotes. Following
// the pipeline precedent: resolve the command via PATH, and when it lands on a
// .cmd/.bat that is a thin `node "<script>" %*` wrapper, peel it and invoke
// node directly with the underlying script (supports %~dp0 self-relative paths).
// Anything else is refused: cmd.exe re-parses the argv it is handed and it is not
// reliably escapable for arbitrary prompt text, so a silent `cmd /c` would dispatch
// a mangled leaf. The error names the launcher so the config can point at the real
// executable instead.

export function resolveExecutable(cmd, { _spawnSync = spawnSync, _env = process.env, _platform = process.platform, _cache } = {}) {
  if (_platform !== "win32") return cmd;
  if (isAbsolute(cmd) || cmd.includes(sep) || cmd.includes("/")) return cmd;
  if (_cache?.has(cmd)) return _cache.get(cmd);
  const r = _spawnSync("where", [cmd], { encoding: "utf8", windowsHide: true, timeout: 5000, env: _env });
  let resolved = cmd;
  if (r.status === 0 && r.stdout) {
    const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // `where` also lists extensionless files (e.g. a POSIX sh shim next to its
    // .cmd twin) — those aren't spawnable on Windows, so prefer real executables.
    resolved = lines.find((l) => /\.(exe|cmd|bat|com)$/i.test(l)) || lines[0] || cmd;
  }
  _cache?.set(cmd, resolved);
  return resolved;
}

// CreateProcess argv quoting (the same rule cmd.exe/CommandLineToArgvW use):
// an argument with no space/tab/quote passes through bare; otherwise it's
// quoted, with a run of backslashes doubled only when it precedes a quote
// (embedded or closing) and a literal quote escaped by one backslash. Used by
// manifest.mjs's win32 command-line-length check — a plain space-join would
// undercount a quote-heavy prompt, since quoting can more than double it.
function quoteArgWin(arg) {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let result = '"';
  let backslashes = 0;
  for (const c of arg) {
    if (c === "\\") {
      backslashes++;
    } else if (c === '"') {
      result += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      result += "\\".repeat(backslashes) + c;
      backslashes = 0;
    }
  }
  return result + "\\".repeat(backslashes * 2) + '"';
}

export function windowsCommandLineLength(argv) {
  return argv.map(quoteArgWin).join(" ").length;
}

export function toSpawnable(argv, { _readFileSync = readFileSync, _spawnSync = spawnSync, _env = process.env, _platform = process.platform, _cache } = {}) {
  let [cmd, ...args] = argv;
  if (_platform !== "win32") return { cmd, args };
  cmd = resolveExecutable(cmd, { _spawnSync, _env, _platform, _cache });
  if (!/\.(bat|cmd)$/i.test(cmd)) return { cmd, args };
  try {
    const content = _readFileSync(cmd, "utf8");
    const m = content.match(/node(?:\.exe)?\s+"([^"]+)"\s+%\*/i);
    if (m && m[1]) {
      const script = m[1].replace(/%~dp0/gi, dirname(cmd) + sep);
      return { cmd: process.execPath, args: [script, ...args] };
    }
  } catch { /* unreadable shim is no more peelable than an opaque one — same refusal below */ }
  throw new Error(
    `cannot spawn '${cmd}': it is not a node shim, and routing it through cmd.exe would re-parse the arguments ` +
    `(a prompt containing quotes comes out mangled); point the config at the real executable this launcher wraps`
  );
}
