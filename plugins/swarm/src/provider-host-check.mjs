// Validate-time check that every non-Claude provider a manifest seats can dispatch on
// this machine. Only a path-mapped (WSL) engine runs it; the Windows run keeps its
// start-of-run preflight.
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { probeProvider, providerConfig } from "./providers.mjs";
import { resolveCursorExecutable } from "./cursor.mjs";
import { defaultProviderRegistry } from "./default-providers.mjs";
import { rerunIds } from "./resume-preview.mjs";
import { loadPathMap } from "./path-map.mjs";
import { clearValidated } from "./validated.mjs";
import { hostId } from "./wsl/paths.mjs";

// Whether `cmd` names an executable on PATH. Not resolveExecutable: that is a no-op off
// win32, so it cannot say whether a tool is installed on Linux.
export function isOnPath(cmd, { env = process.env, platform = process.platform } = {}) {
  if (/[\\/]/.test(cmd)) return existsSync(cmd);
  const exts = platform === "win32" ? ["", ...(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  const dirs = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  return dirs.some((dir) => exts.some((ext) => existsSync(join(dir, cmd + ext))));
}

// A distro session cannot take "host": "windows" itself — validate there refuses it — so the way out names Windows.
const refusal = (id, detail) => {
  const self = hostId();
  const inDistro = self.startsWith("wsl:");
  const install = inDistro ? "install it in this distro, or " : "install it here, or ";
  const windows = inDistro ? 'dispatch from a Windows session with "host": "windows" on the manifest' : 'set "host": "windows" on the manifest';
  return `provider '${id}' cannot dispatch on this machine (${self}): ${detail} — ${install}${windows}`;
};

// `dispatching` is the set of task ids that will run (a resume skips reused leaves), or null for all.
export async function providerProblems(plan, cfg, { probe = probeProvider, onPath = isOnPath, resolveCursor = resolveCursorExecutable, dispatching = null } = {}) {
  const tasks = (plan.tasks ?? []).filter((t) => dispatching === null || dispatching.has(t.id));
  const seats = tasks.flatMap((t) => [t, ...(t.childPlan?.tasks ?? [])]).flatMap((t) => [t.provider, t.fallbackProvider]);
  const seated = [...new Set([...seats, plan.digest?.provider])].filter((id) => id && id !== "claude");
  const registry = defaultProviderRegistry();
  const problems = [];
  for (const id of seated) {
    const result = await probe(id, { config: cfg, registry });
    if (!result.ok) problems.push(refusal(id, result.detail));
    if (id === "codex") {
      const exe = providerConfig(cfg, "codex").path || "codex";
      if (!onPath(exe)) problems.push(refusal(id, `'${exe}' is not on PATH`));
    }
    // Cursor's preflight reads usage only, so the install itself is checked here.
    if (id === "cursor") {
      try { resolveCursor(); } catch (e) { problems.push(refusal(id, e.message)); }
    }
  }
  return problems;
}

export async function refuseUnplaceableProviders(plan, cfg, err, args) {
  // Under a path map this engine is a WSL one: a provider seated here must answer on this machine.
  if (!loadPathMap()) return false;
  const problems = await providerProblems(plan, cfg, { dispatching: rerunIds(plan) });
  if (!problems.length) return false;
  clearValidated(plan, args);
  err("manifest validation failed:");
  for (const problem of problems) err(`  - ${problem}`);
  return true;
}
