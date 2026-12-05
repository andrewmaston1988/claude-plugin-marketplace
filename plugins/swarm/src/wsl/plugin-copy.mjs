// The distro-side copy of the plugin, one directory per version, written once and reused.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const MARKER = ".swarm-copy-complete";
// Where `agy plugin install` vendors the copy. It copies the directory, marker included, so the
// marker there names the version agy's hooks run from.
export const AGY_PLUGIN_DIR = "~/.gemini/config/plugins/swarm";
const PLAIN_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SKIPPED = new Set([".git", "node_modules"]);

function identityLines(dir, prefix, lines) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      identityLines(join(dir, entry.name), rel, lines);
    } else if (entry.isFile()) {
      const { size, mtimeMs } = statSync(join(dir, entry.name));
      lines.push(`${rel}\0${size}\0${Math.trunc(mtimeMs)}\n`);
    }
  }
  return lines;
}

// The plugin's version plus a hash of its file list, sizes and mtimes, so every edit gets a new copy.
export function pluginIdentity(root) {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lines = identityLines(root, "", []).sort();
  const h = createHash("sha256").update(lines.join("")).digest("hex").slice(0, 12);
  return `${version}+${h}`;
}

export function ensurePluginCopy(src, version, root) {
  const base = root.startsWith("~") ? join(homedir(), root.slice(1)) : root;
  const rel = relative(resolve(base), resolve(base, version));
  if (!PLAIN_VERSION.test(version) || rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`swarm: plugin version ${JSON.stringify(version)} — the plugin version must be a plain version string`);
  }
  const copy = join(base, version);
  if (existsSync(join(copy, MARKER))) return copy;
  mkdirSync(base, { recursive: true });
  const temp = `${copy}.tmp-${randomBytes(4).toString("hex")}`;
  try {
    cpSync(src, temp, { recursive: true });
    writeFileSync(join(temp, MARKER), `${version}\n`);
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  try {
    renameSync(temp, copy);
  } catch (error) {
    if (!existsSync(copy)) {
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    if (existsSync(join(copy, MARKER))) {
      rmSync(temp, { recursive: true, force: true });
      return copy;
    }
    rmSync(copy, { recursive: true, force: true });
    renameSync(temp, copy);
  }
  return copy;
}
