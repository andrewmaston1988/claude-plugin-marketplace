// `swarm plugins` — which plugins a leaf starts, the twin of `swarm mcp`. `list` shows the
// machine's installed plugins with today's off/on state; `set` writes the operator's answers
// through the one config write path. Neither touches a run.
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { getConfig, swarmHome, updateUserConfig } from "../src/config.mjs";
import { namesEqual, parseMcpList } from "../src/leaf-mcp.mjs";
import {
  cleanPluginsConfig, isSwarmPlugin, leafPluginsOff, overlapMessage, parsePluginList, pluginServerOverlaps,
} from "../src/leaf-plugins.mjs";
import { out as stdout, err as stderr } from "../src/ui.mjs";
import { flagValues, parseRepoFlag, repoCandidates, runClaudeListing, splitNames, warnOverlapUnchecked } from "./cmd-mcp.mjs";

const projectsOf = (cfg) => (Array.isArray(cfg?.projects) ? cfg.projects : []);
const onOf = (project) => (Array.isArray(project?.plugins?.on) ? project.plugins.on : []);

// The plugin that hosts the engine itself: a leaf started without it has no guard hooks
// and no `SWARM_LEAF` gate, so it is never offered and never accepted.
const swarmRefusal = (id) =>
  `'${id}' is the plugin that runs the leaf guard hooks (they key off SWARM_LEAF) — it cannot be turned off for leaves`;

// The roster a leaf sees. An off id the CLI no longer lists is still offered —
// otherwise setup could never untick it.
export function pluginsReport(cfg, home, listingText) {
  const off = cfg?.plugins?.off || [];
  const decorate = (plugin) => ({
    ...plugin,
    off: off.includes(plugin.id),
    onFor: projectsOf(cfg).filter((p) => onOf(p).includes(plugin.id)).map((p) => p.name),
  });
  const plugins = parsePluginList(listingText)
    .filter((plugin) => !isSwarmPlugin(plugin.id))
    .map((plugin) => decorate({ ...plugin, status: plugin.enabled ? "enabled" : "disabled" }));
  for (const id of off) {
    if (!plugins.some((p) => p.id === id)) plugins.push(decorate({ id, enabled: false, status: "not installed" }));
  }
  const repos = repoCandidates(cfg, home).map(({ name, lastRun }) => ({
    name,
    on: onOf(projectsOf(cfg).find((p) => namesEqual(p.name, name))),
    lastRun: lastRun ? new Date(lastRun).toISOString() : null,
  }));
  return { plugins, repos };
}

function cmdList(rest, { cfg, home, env, spawn, platform, out: write, err: writeErr }) {
  const listed = runClaudeListing(cfg, ["plugin", "list", "--json"], { spawn, env, platform });
  if (!listed.ok) {
    writeErr(`swarm plugins list: \`claude plugin list --json\` failed (${listed.reason}) — run \`claude plugin list\` by hand; nothing was changed.`);
    return 1;
  }
  const report = pluginsReport(cfg, home, listed.text);
  if (rest.includes("--json")) {
    write(JSON.stringify(report, null, 2));
    return 0;
  }
  const width = Math.max(6, ...report.plugins.map((p) => p.id.length), ...report.repos.map((r) => r.name.length));
  write(`plugins (${report.plugins.length}) — leaves start every enabled one unless it is off:`);
  for (const plugin of report.plugins) {
    const turnedOn = plugin.onFor.length ? `  (turned back on by ${plugin.onFor.join(", ")})` : "";
    write(`  ${plugin.id.padEnd(width)}  ${(plugin.off ? "off" : "on").padEnd(3)}  ${plugin.status}${turnedOn}`);
  }
  if (report.repos.length) {
    write("repos leaves have run in, newest first, with the plugins they turn back on:");
    for (const repo of report.repos) {
      write(`  ${repo.name.padEnd(width)}  ${repo.on.length ? repo.on.join(", ") : "defaults only"}`);
    }
  }
  return 0;
}

function cmdSet(rest, { cfg, env, spawn, platform, configPath, out: write, err: writeErr }) {
  const offFlags = flagValues("off", rest);
  if (!offFlags.length) {
    writeErr('swarm plugins set: needs --off <a@m,b@m> — pass --off "" to turn every plugin back on.');
    return 1;
  }
  const repos = [];
  for (const raw of flagValues("repo", rest)) {
    const repo = parseRepoFlag(raw);
    if (!repo || !repo.name) {
      writeErr(`swarm plugins set: --repo wants <repo>=<plugins> — e.g. --repo "rts-mobile=pipeline@market"; got '${raw}'`);
      return 1;
    }
    repos.push(repo);
  }
  // The last answer for a repo, and the last `--off`, win — as in `swarm mcp set`.
  const lastByRepo = [...new Map(repos.map((r) => [r.name.toLowerCase(), r])).values()];
  const off = splitNames(offFlags[offFlags.length - 1]);

  const refused = [...off, ...lastByRepo.flatMap((r) => r.on)].find(isSwarmPlugin);
  if (refused) {
    writeErr(`swarm plugins set: ${swarmRefusal(refused)}`);
    return 1;
  }

  // Listed before the write: the roster lets the overlap check see a plugin's server the
  // config never names.
  const mcpListed = runClaudeListing(cfg, ["mcp", "list"], { spawn, env, platform });
  warnOverlapUnchecked(mcpListed, writeErr);
  const installedServers = mcpListed.ok ? parseMcpList(mcpListed.text).map((s) => s.name) : [];

  let written;
  try {
    written = updateUserConfig((next) => {
      const cleaned = cleanPluginsConfig(next, { off, repos: lastByRepo });
      const [clash] = pluginServerOverlaps({ cfg: cleaned, roster: installedServers });
      if (clash) throw new Error(overlapMessage(clash));
      return cleaned;
    }, configPath, env);
  } catch (e) {
    writeErr(`swarm: ${e.message}`);
    return 1;
  }

  const shape = {};
  if (written.config.plugins) shape.plugins = written.config.plugins;
  if (written.config.projects) shape.projects = written.config.projects;
  write(`config: ${written.path}`);
  write(JSON.stringify(shape, null, 2));

  const projectNamed = (name) => projectsOf(written.config).find((p) => namesEqual(p.name, name));
  const rows = lastByRepo.map((repo) => ({ label: repo.name, project: projectNamed(repo.name) }));
  const width = Math.max(16, ...rows.map((r) => r.label.length));
  const cell = (project) => {
    const list = leafPluginsOff({ project, cfg: written.config });
    return list.length ? `off ${list.join(", ")}` : "off none";
  };
  write("leaf plugins:");
  for (const row of rows) write(`  ${row.label.padEnd(width)}  ${cell(row.project)}`);
  write(`  ${"every other repo".padEnd(width)}  ${cell(undefined)}`);
  return 0;
}

export function cmdPlugins(rest = [], options = {}) {
  const env = options.env ?? process.env;
  const ctx = {
    cfg: options.cfg ?? getConfig(),
    home: options.home ?? swarmHome(env),
    env,
    spawn: options.spawn ?? nodeSpawnSync,
    platform: options.platform ?? process.platform,
    configPath: options.configPath ?? env.SWARM_CONFIG,
    out: options.out ?? stdout,
    err: options.err ?? stderr,
  };
  const [sub, ...tail] = rest;
  if (sub === "list") return cmdList(tail, ctx);
  if (sub === "set") return cmdSet(tail, ctx);
  if (options.usage) ctx.err(options.usage);
  else ctx.err("swarm plugins: subcommands are `list [--json]` and `set --off <a@m,b@m> [--repo <repo>=<plugins>]…`");
  return 1;
}
