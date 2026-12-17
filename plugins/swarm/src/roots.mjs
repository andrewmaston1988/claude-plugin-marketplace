import * as nodePath from "node:path";
import { isWindowsPath } from "./wsl/paths.mjs";

// Paths that differ only in separator style, case or a trailing/doubled separator are
// one root. A Windows-spelled path is always resolved and compared as win32 and
// lowercased, on every platform; a Linux spelling keeps its case off win32.
// Exported so the intersection compares the same way this check does — raw string
// equality silently drops C:\code against C:/code.
// `_path` is a test seam only: resolve("/") on win32 is the current drive root, so the
// POSIX filesystem root is otherwise unreachable from a Windows runner.
export function normalizeForCompare(path, { _path = nodePath } = {}) {
  const win = isWindowsPath(path);
  const p = win ? nodePath.win32 : _path;
  let normalized = p.resolve(path).replace(/[\\/]+/g, p.sep);
  if (normalized.length > 1 && (normalized.endsWith("\\") || normalized.endsWith("/"))) {
    normalized = normalized.slice(0, -1);
  }
  return win || process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

// True when dir is root or lives underneath it (path-boundary aware). Takes absolute paths
// only: a relative or UNC dir is never resolved against a drive root. A Windows spelling
// and a Linux spelling never match each other.
export function isUnderRoot(dir, root, { _path = nodePath } = {}) {
  const win = isWindowsPath(root);
  if (win !== isWindowsPath(dir)) return false;
  const d = normalizeForCompare(dir, { _path });
  const r = normalizeForCompare(root, { _path });
  const sep = win ? "\\" : _path.sep;
  // A root that already ends in the separator is its own boundary: "/" + "/" is "//",
  // which matches no descendant.
  return d === r || d.startsWith(r.endsWith(sep) ? r : r + sep);
}

// win32 absolute (C:\ or C:/) or POSIX absolute (/…). resolve() would otherwise
// glue a drive-letter path onto cwd.
export function isAbsoluteish(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\");
}

// The rules a path is spelled by: win32 for a drive or UNC spelling, posix for one rooted at
// `/`, the host's own for a relative path.
function spellingOf(p) {
  if (typeof p === "string" && (isWindowsPath(p) || /^[\\/]{2}/.test(p))) return nodePath.win32;
  return typeof p === "string" && (p.startsWith("/") || p.startsWith("\\")) ? nodePath.posix : nodePath;
}

// Resolve a path in the spelling it carries. A caller-supplied or git-printed path keeps its
// own root: resolving `/repo` with the host's win32 rules re-roots it onto the current drive
// (`C:\repo`), which is not the path anyone named. The anchor is the last absolute part — the
// same argument `resolve` itself would root on.
export function resolveSpelled(...parts) {
  const text = parts.filter((p) => typeof p === "string");
  const anchor = [...text].reverse().find((p) => isAbsoluteish(p)) ?? text[0];
  const p = spellingOf(anchor);
  const local = p === nodePath.posix ? parts.map((part) => part.replace(/\\/g, "/")) : parts;
  return p.resolve(...local);
}

// `dirname` under the same spelling rule, for a path whose parent is named in its own form.
export function dirnameSpelled(path) {
  return spellingOf(path).dirname(path);
}
