// Validators for the config keys that shape a leaf's session: projects, mcp and plugins.
import { isSwarmPlugin } from "./leaf-plugins.mjs";

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const KNOWN_PROJECT_HOOK_KEYS = new Set(["preToolUse"]);
const PROJECTS_EXAMPLE = '"projects": [{"name": "myrepo", "hooks": {"preToolUse": "cmd"}}]';
const PROJECT_MCP_EXAMPLE = '{"name": "rts-mobile", "mcp": {"on": ["blender"]}}';
const PROJECT_PLUGINS_EXAMPLE = '{"name": "rts-mobile", "plugins": {"on": ["superpowers@claude-plugins-official"]}}';
export const PLUGINS_OFF_EXAMPLE = '"plugins": {"off": ["superpowers@claude-plugins-official"]}';

// Each entry: name (required, non-empty, unique) + hooks, mcp and/or plugins. `hooks` is
// reserved for later hook events, so an unknown key there is a hard error naming
// the known ones. `mcp.on` names the servers this repo's leaves get back.
export function validateProjects(projects) {
  if (!Array.isArray(projects)) {
    throw new Error(`projects must be an array — e.g. ${PROJECTS_EXAMPLE} in ~/.swarm/config.json`);
  }
  const seen = new Set();
  projects.forEach((p, i) => {
    if (!isPlainObject(p) || typeof p.name !== "string" || !p.name) {
      throw new Error(`projects[${i}].name must be a non-empty string — e.g. ${PROJECTS_EXAMPLE}`);
    }
    if (seen.has(p.name)) {
      throw new Error(`projects[${i}].name '${p.name}' is a duplicate — project names must be unique`);
    }
    seen.add(p.name);
    if (p.hooks === undefined && p.mcp === undefined && p.plugins === undefined) {
      throw new Error(`projects[${i}] '${p.name}' sets neither hooks, mcp nor plugins — e.g. ${PROJECT_MCP_EXAMPLE} in ~/.swarm/config.json`);
    }
    if (p.hooks !== undefined) {
      if (!isPlainObject(p.hooks)) {
        throw new Error(`projects[${i}].hooks must be an object — e.g. ${PROJECTS_EXAMPLE}`);
      }
      for (const k of Object.keys(p.hooks)) {
        if (!KNOWN_PROJECT_HOOK_KEYS.has(k)) {
          throw new Error(`projects[${i}].hooks has unknown key '${k}' — known keys: ${[...KNOWN_PROJECT_HOOK_KEYS].join(", ")}`);
        }
      }
      if (p.hooks.preToolUse !== undefined && typeof p.hooks.preToolUse !== "string") {
        throw new Error(`projects[${i}].hooks.preToolUse must be a command string — e.g. ${PROJECTS_EXAMPLE}`);
      }
    }
    if (p.mcp !== undefined) {
      if (!isPlainObject(p.mcp)) {
        throw new Error(`projects[${i}].mcp must be an object — e.g. ${PROJECT_MCP_EXAMPLE}`);
      }
      for (const k of Object.keys(p.mcp)) {
        if (k !== "on") {
          throw new Error(`projects[${i}].mcp has unknown key '${k}' — known keys: on — e.g. ${PROJECT_MCP_EXAMPLE}`);
        }
      }
      if (p.mcp.on !== undefined && (!Array.isArray(p.mcp.on) || p.mcp.on.some((s) => typeof s !== "string" || !s))) {
        throw new Error(`projects[${i}].mcp.on must be an array of non-empty server names — e.g. ${PROJECT_MCP_EXAMPLE}`);
      }
    }
    if (p.plugins !== undefined) validatePluginNames(p.plugins, "on", `projects[${i}].plugins`, PROJECT_PLUGINS_EXAMPLE);
  });
}

// `plugins` is `{off: [ids]}` on the machine and `{on: [ids]}` on a project: one object
// with one known key holding plugin ids (`<name>@<marketplace>`).
export function validatePluginNames(value, key, path, example, where = "") {
  if (!isPlainObject(value)) {
    throw new Error(`${path}${where} must be an object — e.g. ${example}`);
  }
  for (const k of Object.keys(value)) {
    if (k !== key) throw new Error(`${path}${where} has unknown key '${k}' — known keys: ${key} — e.g. ${example}`);
  }
  if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key].some((s) => typeof s !== "string" || !s))) {
    throw new Error(`${path}.${key}${where} must be an array of non-empty plugin ids — e.g. ${example}`);
  }
  const swarmId = (value[key] || []).find(isSwarmPlugin);
  if (swarmId) {
    throw new Error(`${path}.${key}${where} names '${swarmId}' — swarm's own plugin carries the leaf guard hooks (they key off SWARM_LEAF), so it cannot be listed — e.g. ${example}`);
  }
}

// The machine-wide off list: servers every leaf skips unless a repo or a task
// turns one back on. Absent (or an empty `off`) means every server is on.
export function validateMcp(value, path) {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    throw new Error(`mcp in ${path} must be an object — e.g. "mcp": {"off": ["blender"]}`);
  }
  for (const k of Object.keys(value)) {
    if (k !== "off") {
      throw new Error(`mcp in ${path} has unknown key '${k}' — known keys: off — e.g. "mcp": {"off": ["blender"]}`);
    }
  }
  if (value.off !== undefined && (!Array.isArray(value.off) || value.off.some((s) => typeof s !== "string" || !s))) {
    throw new Error(`mcp.off in ${path} must be an array of non-empty server names — e.g. "mcp": {"off": ["blender", "plugin:slack-bridge:slack-bridge-remote"]}`);
  }
}
