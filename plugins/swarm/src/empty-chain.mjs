// Undo a directory chain created by an engine claim's recursive mkdir. `rmdir` only — a
// non-empty directory stops the walk — and bounded by a stop point, a containment root and
// the `only` set the claim recorded, so an operator-owned ancestor is never removed.
import { rmdirSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

const inside = (p, root) => p === root || p.startsWith(root + sep);

/**
 * The one post-claim rollback: remove only what the claim's mkdir created, confined within
 * `home` and stopping at the first matching boundary in `roots` (or `home`).
 */
export function rollbackClaimDirs(dir, { home, created, roots = [] } = {}) {
  const start = resolve(dir);
  const boundary = [...roots.map((r) => resolve(r)), resolve(home)]
    .find((r) => start === r || start.startsWith(r + sep));
  rmdirEmptyChain(start, { stopAt: boundary ?? start, within: resolve(home), only: created ?? [] });
}

/**
 * Remove `dir`, then each empty parent. `stopAt` is never removed; the walk also stops on
 * leaving `within` or leaving `only` (the dirs this caller created). Anything outside those
 * bounds belongs to someone else. Returns the number of directories removed.
 */
export function rmdirEmptyChain(dir, { stopAt = dir, within = dir, only } = {}) {
  const start = resolve(dir);
  const stop = resolve(stopAt);
  const root = resolve(within);
  const allowed = only === undefined ? null : new Set([...only].map((p) => resolve(p)));
  if (allowed && !allowed.has(start)) return 0;
  if (!inside(start, root) || start === root) return 0;
  let removed = 0;
  for (let cur = start; ;) {
    if (cur !== start && (!inside(cur, root) || (allowed && !allowed.has(cur)))) return removed;
    try { rmdirSync(cur); } catch { return removed; }
    removed += 1;
    const parent = dirname(cur);
    if (parent === cur || parent === stop || !inside(parent, root)) return removed;
    cur = parent;
  }
}
