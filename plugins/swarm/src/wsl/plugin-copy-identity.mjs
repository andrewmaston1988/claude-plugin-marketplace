// The WSL mirror's identity: every file's size and mtime, minus the generated artifacts and
// the resolved state-root subtree, so a fetch-log write or a host binary never re-copies the tree.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fetchStateDir } from "../config.mjs";

export const SKIPPED = new Set([".git", "node_modules"]);
// A Windows `.exe` in the tree would change the identity on every host fetch without supplying the
// Linux binary; the Node stamp, stage files and Rust output are reproducible. Entry points stay.
const GENERATED = new Set(["bin/swarm", "bin/swarm.exe", "bin/.node-version"]);

// The resolved `<state-root>` subtree relative to `root` when it sits inside it: a plugin-local
// `SWARM_HOME=state` must enter neither the identity nor the copy.
export function stateSubtree(root) {
  try {
    const rel = relative(resolve(root), resolve(fetchStateDir(root).stateRoot)).split(sep).join("/");
    return !rel || rel === "." || rel.startsWith("..") || isAbsolute(rel) ? null : rel;
  } catch {
    return null;
  }
}

export function generated(rel, stateRel) {
  if (GENERATED.has(rel)) return true;
  if (rel.startsWith("bin/") && !rel.slice(4).includes("/") && rel.slice(4).includes(".part-")) return true;
  if (rel === "rust/target" || rel.startsWith("rust/target/")) return true;
  return Boolean(stateRel && (rel === stateRel || rel.startsWith(`${stateRel}/`)));
}

function identityLines(dir, prefix, lines, stateRel) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (generated(rel, stateRel)) continue;
    if (entry.isDirectory()) identityLines(join(dir, entry.name), rel, lines, stateRel);
    else if (entry.isFile()) {
      const { size, mtimeMs } = statSync(join(dir, entry.name));
      lines.push(`${rel}\0${size}\0${Math.trunc(mtimeMs)}\n`);
    }
  }
  return lines;
}

// The version plus a hash of the file list, sizes and mtimes, so every edit gets a new copy.
export function pluginIdentity(root) {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lines = identityLines(root, "", [], stateSubtree(root)).sort();
  return `${version}+${createHash("sha256").update(lines.join("")).digest("hex").slice(0, 12)}`;
}
