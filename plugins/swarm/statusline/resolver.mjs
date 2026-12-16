#!/usr/bin/env node
// Self-resolving shim for anything this plugin ships. `swarm statusline install` and
// `swarm serve install-autostart` copy this file to a STABLE path under ~/.swarm/ and
// point settings.json / the Windows Startup launcher there — never at the plugin's
// sha-versioned cache dir, which changes on every plugin update and silently strands
// whatever was pinned to it. On each invocation this looks up the active install and
// runs the requested script from THAT.
//
//   node resolver.mjs                          statusline (default, no args)
//   node resolver.mjs <rel/path.mjs> [args…]   any script in the active install
//
// Statusline mode must never error: a failed paint prints a blank line and exits 0.
// Every other target propagates its exit code — a launcher that reports success while
// starting nothing is precisely the silent failure this shim exists to prevent.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// One key for both hosts: the Codex marketplace index reuses the Claude marketplace's
// name, so `swarm@<marketplace>` is the same string wherever it is installed.
const PLUGIN_KEY = "swarm@andrewmaston1988-claude-plugins";

const launcherExe = (platform) => (platform === "win32" ? "swarm.exe" : "swarm");

// CLI mode prefers the native launcher: the plugin-tree copy first, then the read-only
// publish at <state-root>/bin/<key>/swarm[.exe]. The resolver is copied standalone, so
// `fetchStateDir` is imported dynamically from the resolved install rather than a
// source-relative path; if that module or helper is unavailable only the state-root
// probe is skipped, leaving the `node bin/swarm.mjs` fallback. Statusline mode loads none.
// Every launcher spawn carries --plugin-root so a state-root publish resolves the
// active install rather than its own folder.
export async function launcherFor({ installPath, platform = process.platform, env = process.env, _existsSync = existsSync, _importConfig } = {}) {
  const exe = launcherExe(platform);
  const local = join(installPath, "bin", exe);
  if (_existsSync(local)) return local;
  let state = null;
  try {
    const url = pathToFileURL(join(installPath, "src", "config.mjs")).href;
    const mod = await (_importConfig ? _importConfig(url) : import(url));
    if (typeof mod?.fetchStateDir === "function") state = mod.fetchStateDir(installPath, env);
  } catch {
    /* helper unavailable — skip only the state-root probe */
  }
  if (state && typeof state.stateRoot === "string" && typeof state.key === "string") {
    const published = join(state.stateRoot, "bin", state.key, exe);
    if (_existsSync(published)) return published;
  }
  return null;
}

export async function runResolver({ argv = process.argv.slice(2), env = process.env, platform = process.platform, _existsSync = existsSync, _spawnSync = spawnSync, _importConfig } = {}) {
  const [targetRel, ...passArgs] = argv;
  const statuslineMode = !targetRel;
  const rel = targetRel || "statusline/swarm-statusline.mjs";

  function fail(why) {
    process.stderr.write(`swarm resolver: ${why}\n`);
    if (statuslineMode) process.stdout.write("\n");
    return statuslineMode ? 0 : 1;
  }

  const registryOverride = env.SWARM_PLUGIN_REGISTRY;
  const registry = registryOverride || join(homedir(), ".claude", "plugins", "installed_plugins.json");

  function claudeInstall() {
    if (!_existsSync(registry)) return null;
    const entries = JSON.parse(readFileSync(registry, "utf8"))?.plugins?.[PLUGIN_KEY] ?? [];
    const userScoped = entries.filter((e) => e.scope === "user");
    const pool = userScoped.length ? userScoped : entries;
    pool.sort((a, b) => (b.lastUpdated || "").localeCompare(a.lastUpdated || ""));
    return pool[0]?.installPath ?? null;
  }

  // Codex ships no registry file. An install is a directory under
  // ~/.codex/plugins/cache/<marketplace>/<name>/<version>/, switched on by a config.toml
  // table. Sliced by hand rather than parsed: one table is all that is read, and the
  // zero-runtime-dependency rule forbids pulling a TOML parser in for it.
  function codexInstall() {
    const [name, marketplace] = PLUGIN_KEY.split("@");
    const config = join(homedir(), ".codex", "config.toml");
    if (!_existsSync(config)) return null;
    const header = `[plugins."${PLUGIN_KEY}"]`;
    const text = readFileSync(config, "utf8");
    const at = text.indexOf(header);
    if (at < 0) return null;
    // Stop at the next table header, or a later table's `enabled = true` would
    // switch this plugin on.
    const table = text.slice(at + header.length).split("\n[")[0];
    if (!/^\s*enabled\s*=\s*true\s*$/m.test(table)) return null;

    const base = join(homedir(), ".codex", "plugins", "cache", marketplace, name);
    if (!_existsSync(base)) return null;
    // Newest by mtime, never by version string — the version dirs Codex mints in
    // practice are "0.1.0", "26.911.61220" and a bare sha, which share no ordering.
    const installs = readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(base, e.name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return installs[0] ?? null;
  }

  // An explicit SWARM_PLUGIN_REGISTRY names a Claude-shaped registry file, so honouring
  // it means not falling through to a Codex install the operator did not point at.
  const hosts = [["claude", claudeInstall, registry]];
  if (!registryOverride) hosts.push(["codex", codexInstall, join(homedir(), ".codex", "config.toml")]);

  let installPath = null;
  const tried = [];
  for (const [host, find, where] of hosts) {
    try {
      installPath = find();
      if (installPath) break;
      tried.push(`${host}: no install in ${where}`);
    } catch (e) {
      tried.push(`${host}: ${where}: ${e.message}`);
    }
  }

  if (!installPath) {
    return fail(`${PLUGIN_KEY} not installed (${tried.join("; ")}) — try /reload-plugins`);
  }

  let spawnCmd = process.execPath;
  let spawnArgs;
  if (!statuslineMode && rel === "bin/swarm.mjs") {
    const launcher = await launcherFor({ installPath, platform, env, _existsSync, _importConfig });
    if (launcher) {
      spawnCmd = launcher;
      spawnArgs = ["--plugin-root", installPath, ...passArgs];
    }
  }

  const target = join(installPath, ...rel.split("/"));
  if (!spawnArgs) {
    if (!_existsSync(target)) {
      return fail(`${PLUGIN_KEY} has no ${rel} — try /reload-plugins`);
    }
    spawnArgs = [target, ...passArgs];
  }

  const r = _spawnSync(spawnCmd, spawnArgs, { stdio: "inherit", windowsHide: true });
  // A null status means the child died without one — killed by signal, or never
  // spawned. Statusline mode swallows that by contract; every other caller is a
  // CLI whose exit code is read, so say what happened and fail.
  if (r.status == null && !statuslineMode) {
    process.stderr.write(`swarm resolver: ${rel} ended without an exit code${r.error ? ` (${r.error.message})` : r.signal ? ` (killed by ${r.signal})` : ""}\n`);
  }
  return r.status ?? (statuslineMode ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await runResolver());
}
