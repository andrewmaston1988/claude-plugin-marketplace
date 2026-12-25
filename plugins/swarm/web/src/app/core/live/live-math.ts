import { RunDetail, RunSummary, TaskRow } from '../api/models';

export const LIVE_STATES: ReadonlySet<string> = new Set([
  'running',
  'pending',
  'retrying',
  'rate-limited',
  'quota',
]);

export const abortCounts = (byState: Record<string, number> | null | undefined): Record<string, number> => {
  const out: Record<string, number> = { ...(byState ?? {}) };
  let moved = 0;
  for (const s of LIVE_STATES) {
    if (out[s]) {
      moved += out[s];
      delete out[s];
    }
  }
  if (moved > 0) out['aborted'] = (out['aborted'] ?? 0) + moved;
  return out;
};

export const showAllRow = (
  group: string,
  opts: { open: boolean; total: number; shown: number; expanded: ReadonlySet<string> },
): boolean => !!opts.open && opts.total > opts.shown && !opts.expanded.has(group);

export const expandQuery = (expanded: Iterable<string> | null | undefined): string => {
  const parts = [...(expanded ?? [])].map((g) => `expand=${encodeURIComponent(g)}`);
  return parts.length ? `?${parts.join('&')}` : '';
};

export const quietSecs = (task: Pick<TaskRow, 'state' | 'lastEventMs'>, now: number): number | null => {
  if (task.state !== 'running' || task.lastEventMs == null) return null;
  return Math.round((now - task.lastEventMs) / 1000);
};

export const projectOrder = (byProject: ReadonlyMap<string, readonly RunSummary[]>): string[] => {
  const newestLiveStart = (rows: readonly RunSummary[]): number | null => {
    const live = rows.filter((r) => r.active);
    return live.length ? Math.max(...live.map((r) => r.startedMs)) : null;
  };
  return [...byProject.keys()].sort((a, b) => {
    const rowsA = byProject.get(a) ?? [];
    const rowsB = byProject.get(b) ?? [];
    const la = newestLiveStart(rowsA);
    const lb = newestLiveStart(rowsB);
    if (la != null && lb != null) return lb - la;
    if (la != null) return -1;
    if (lb != null) return 1;
    return (rowsB[0]?.mtimeMs ?? 0) - (rowsA[0]?.mtimeMs ?? 0);
  });
};

type RunEnd = Pick<RunDetail, 'finishedMs' | 'abortedMs' | 'stoppedMs'> | null | undefined;

/** Null while the run is live. */
export const runEndMs = (run: RunEnd): number | null => run?.finishedMs || run?.stoppedMs || run?.abortedMs || null;

/** The run that ended last. The time its files were written decides only among runs whose end is not known. */
export const lastEnded = (runs: readonly RunSummary[]): RunSummary | null =>
  runs.reduce<RunSummary | null>((last, r) => {
    if (!last) return r;
    const [a, b] = [runEndMs(r) ?? 0, runEndMs(last) ?? 0];
    return a > b || (a === b && r.mtimeMs > last.mtimeMs) ? r : last;
  }, null);

export const runEnded = (run: RunEnd): boolean => runEndMs(run) !== null;

export const reconnectDelay = (attempt: number): number =>
  Math.min(30_000, 1_000 * 2 ** attempt);

export interface PollView {
  name: string;
  run?: string | null;
}

export const shouldPoll = (
  view: PollView | null | undefined,
  run: Pick<RunDetail, 'finishedMs' | 'abortedMs' | 'stoppedMs'> | null | undefined,
): boolean => {
  if (view && (view.name === 'runs' || view.name === 'overview')) return true;
  if (!run || !view || !view.run) return false;
  return !runEnded(run);
};

export const finishedSince = (
  seen: ReadonlyMap<string, boolean>,
  runs: readonly RunSummary[] | null | undefined,
): { finished: string[]; seen: Map<string, boolean> } => {
  const next = new Map(seen);
  const finished: string[] = [];
  for (const r of runs ?? []) {
    const key = `${r.project}/${r.name}`;
    if (next.get(key) === true && !r.active) finished.push(r.name);
    next.set(key, r.active);
  }
  return { finished, seen: next };
};

export const runRowKey = (r: Pick<RunSummary, 'project' | 'name' | 'rootLabel'>): string =>
  r.rootLabel ? `${r.rootLabel}/${r.project}/${r.name}` : `${r.project}/${r.name}`;

