import { TaskRow } from '../api/models';

/**
 * Transitive reduction: drop edge U -> N when U is already an ancestor of another
 * upstream of N. Cycle-safe via a visiting set.
 */
export function reduceEdges(targetsByKey: ReadonlyMap<string, readonly string[] | ReadonlySet<string>>): Map<string, string[]> {
  const ancestors = new Map<string, Set<string>>();
  const visiting = new Set<string>();

  const getAncestors = (key: string): Set<string> => {
    const cached = ancestors.get(key);
    if (cached) return cached;
    if (visiting.has(key)) return new Set();
    visiting.add(key);
    const out = new Set<string>();
    for (const parent of targetsByKey.get(key) ?? []) {
      out.add(parent);
      for (const grand of getAncestors(parent)) {
        out.add(grand);
      }
    }
    visiting.delete(key);
    ancestors.set(key, out);
    return out;
  };

  const reduced = new Map<string, string[]>();
  for (const [key, parents] of targetsByKey.entries()) {
    const uniq = [...new Set(parents)];
    const kept = uniq.filter((u) =>
      !uniq.some((other) => other !== u && getAncestors(other).has(u)),
    );
    reduced.set(key, kept);
  }
  return reduced;
}

export function nodeSubgraph(tasks: readonly TaskRow[], nodeId: string): TaskRow[] {
  return tasks.filter(
    (t) =>
      t.id === nodeId ||
      t.parent === nodeId ||
      t.id.startsWith(`${nodeId}/`) ||
      t.id.startsWith(`${nodeId}:`),
  );
}
