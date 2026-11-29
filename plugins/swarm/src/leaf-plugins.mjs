// Which plugins a leaf starts. Pure, and the same shape as leaf-mcp.mjs: the CLI's own
// plugin ids (`<name>@<marketplace>`, as `claude plugin list --json` prints them) are the
// vocabulary, and the off set is the machine's list minus what the leaf's repo turns back on.
import { cleanLeafConfig, leafMcpOff } from "./leaf-mcp.mjs";

export function leafPluginsOff({ project, cfg }) {
  const on = new Set(project?.plugins?.on || []);
  return [...new Set((cfg?.plugins?.off || []).filter((id) => !on.has(id)))].sort();
}

// `<name>` of `<name>@<marketplace>`: what a plugin's MCP servers are prefixed with.
export function pluginName(id) {
  const text = String(id);
  const at = text.lastIndexOf("@");
  return at > 0 ? text.slice(0, at) : text;
}

// swarm's own plugin: it carries the leaf guard hooks, so no leaf may start without it.
export const isSwarmPlugin = (id) => pluginName(id) === "swarm";

// `claude plugin list --json`'s body: one entry per install scope, so an id can repeat.
// Anything that is not that array is not a listing.
export function parsePluginList(text) {
  let rows;
  try { rows = JSON.parse(String(text || "")); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const seen = new Map();
  for (const row of rows) {
    if (typeof row?.id !== "string" || !row.id || seen.has(row.id)) continue;
    seen.set(row.id, { id: row.id, enabled: row.enabled !== false });
  }
  return [...seen.values()];
}

export const cleanPluginsConfig = (rawCfg, options) => cleanLeafConfig(rawCfg, "plugins", options);

// A plugin cannot be off while one of its own MCP servers is on: the server's tools
// would load with their plugin gone. Judged per repo (and the default for every repo not
// in `projects`) from the config alone, plus whatever `roster` the caller knows is installed
// (`claude mcp list`). A server the config never names is on by default, so without a roster
// only a server the config itself names — in `mcp.off` or a repo's `mcp.on` — can conflict.
export function pluginServerOverlaps({ cfg, roster = [] }) {
  const projects = Array.isArray(cfg?.projects) ? cfg.projects : [];
  const servers = new Set([
    ...roster,
    ...(cfg?.mcp?.off || []),
    ...projects.flatMap((project) => project?.mcp?.on || []),
  ]);
  const found = [];
  for (const scope of [undefined, ...projects]) {
    const mcpOff = leafMcpOff({ project: scope, cfg, allowedTools: "" });
    for (const plugin of leafPluginsOff({ project: scope, cfg })) {
      const prefix = `plugin:${pluginName(plugin)}:`;
      for (const server of [...servers].sort()) {
        if (server.startsWith(prefix) && !mcpOff.includes(server)) found.push({ repo: scope?.name ?? null, plugin, server });
      }
    }
  }
  return found;
}

export function overlapMessage({ repo, plugin, server }) {
  const where = repo === null ? "every repo without its own setting" : `repo '${repo}'`;
  const give = repo === null ? "" : ` (--repo ${repo}=${plugin})`;
  return `plugin '${plugin}' is off for ${where} while its MCP server '${server}' is on — ` +
    `give the plugin back to that repo${give}, or turn the server off (swarm mcp set --off …)`;
}

// The `validate` line beside `leaf mcp:`; null when the machine turns nothing off.
export function pluginsReportLine({ cfg, project, repoName, off }) {
  const machineOff = cfg?.plugins?.off || [];
  if (!machineOff.length) return null;
  const repoOn = machineOff.filter((id) => !off.includes(id) && (project?.plugins?.on || []).includes(id));
  const note = repoOn.length ? ` (${repoName} turns on ${repoOn.join(", ")})` : "";
  return `leaf plugins: off ${off.length ? off.join(", ") : "none"}${note}`;
}
