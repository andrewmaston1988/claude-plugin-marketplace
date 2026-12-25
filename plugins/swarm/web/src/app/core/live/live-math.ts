import { RunDetail, RunSummary, TaskRow, TokenCounts } from '../api/models';

export const workTokens = (t: number | TokenCounts | null | undefined): number => {
  if (t == null) return 0;
  if (typeof t === 'number') return Number.isFinite(t) ? t : 0;
  if (t.input == null && t.output == null && t.cacheCreation == null && typeof t.total === 'number') {
    return t.total;
  }
  return (t.input ?? 0) + (t.output ?? 0) + (t.cacheCreation ?? 0);
};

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

export const runState = (
  r: Pick<RunSummary, 'active' | 'aborted' | 'stopped' | 'byState'>,
): 'ok' | 'run' | 'warn' | 'bad' => {
  const by = r.byState ?? {};
  if (r.active) {
    if ((by['rate-limited'] ?? 0) + (by['quota'] ?? 0) + (by['retrying'] ?? 0) > 0) return 'warn';
    return 'run';
  }
  if (r.aborted || r.stopped) return 'bad';
  const bad =
    (by['failed'] ?? 0) +
    (by['failed:timeout'] ?? 0) +
    (by['failed:stopped'] ?? 0) +
    (by['blocked'] ?? 0) +
    (by['aborted'] ?? 0);
  return bad > 0 ? 'bad' : 'ok';
};

export const fmtDur = (ms: number | null | undefined): string => {
  if (ms == null) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m >= 60
    ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** "45s", "2m 5s", "38m", "1h 5m". */
export const shortDur = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 10) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
};

export const fmtTok = (n: number | TokenCounts | null | undefined): string => {
  const v = workTokens(n);
  if (!v) return '—';
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${Math.round(v / 1e3)}k`;
  return String(v);
};

export const fmtScore = (v: number | null | undefined): string =>
  v == null ? '—' : v.toFixed(2);

export const fmtMult = (m: number | null | undefined): string =>
  m == null ? '—' : `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}×`;

export const projectOpen = (project: string, openProjects: ReadonlySet<string>): boolean =>
  openProjects.has(project);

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

export const agoText = (ms: number, now: number): string => {
  const s = Math.round((now - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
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

/** "13:05" today, "Thu 19:06" in the last week, "12 Dec, 19:06" before. */
export const whenText = (ms: number, now: number): string => {
  const [at, today] = [new Date(ms), new Date(now)];
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === today.toDateString()) return time;
  return now - ms < 6 * 86_400_000
    ? `${at.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`
    : `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`;
};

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

export const STATE_GLYPH: Record<string, string> = {
  ok: '✓',
  skipped: '✓',
  running: '◐',
  retrying: '↻',
  'rate-limited': '⧖',
  quota: '⏳',
  failed: '✗',
  'failed:timeout': '✗',
  'failed:stopped': '✗',
  blocked: '⊘',
  pending: '·',
  aborted: '✕',
};

export const baseModel = (m: string | null | undefined): string =>
  (m ?? '').replace(/(:|-)(\d+-)?cloud$/, '');

/** A model's name where models stand side by side: two dated versions of one model keep their dates. */
export const modelLabel = (model: string): string => model.replace(/[:-]cloud$/, '');

/** The server's reason for "best value", with models named as they are everywhere else. */
export const claimText = (claim: string): string => claim.replace(/[:-]cloud\b/g, '');

export const PROVIDER_KEY = (raw: string | null | undefined): string => {
  const s = (raw ?? '').toLowerCase();
  if (s.includes('claude') || s.includes('anthropic')) return 'claude';
  if (s.includes('codex') || s.includes('openai')) return 'codex';
  if (s.includes('cursor')) return 'cursor';
  if (s.includes('antigravity') || s.includes('gemini')) return 'antigravity';
  if (s.includes('ollama')) return 'ollama';
  return s || 'unknown';
};
