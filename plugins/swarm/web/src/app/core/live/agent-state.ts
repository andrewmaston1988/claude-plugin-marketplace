import { TaskRow } from '../api/models';
import { quietSecs } from './live-math';

export type Tone = 'done' | 'run' | 'hold' | 'wait' | 'kept' | 'bad';

export interface AgentState {
  word: string;
  tone: Tone;
  /** Seconds without a sign of life, once past the run's limit. */
  quietFor?: number;
}

const FIXED: Record<string, AgentState> = {
  ok: { word: 'Done', tone: 'done' },
  retrying: { word: 'Retrying', tone: 'hold' },
  'rate-limited': { word: 'Rate limit', tone: 'hold' },
  quota: { word: 'Out of quota', tone: 'hold' },
  pending: { word: 'Waiting', tone: 'wait' },
  blocked: { word: 'Blocked', tone: 'wait' },
  failed: { word: 'Failed', tone: 'bad' },
  'failed:timeout': { word: 'Timed out', tone: 'bad' },
  'failed:stopped': { word: 'Stopped', tone: 'bad' },
  aborted: { word: 'Cut off', tone: 'bad' },
};

export type StateInput = Pick<TaskRow, 'state' | 'durationMs' | 'lastEventMs' | 'quiet'>;

/** The engine writes `skipped` both for work kept from an earlier attempt, which has a duration, and for a false condition, which has none. */
export function agentState(task: StateInput, now = 0, quietWarnMs = 60_000): AgentState {
  if (task.state === 'skipped') {
    return { word: task.durationMs ? 'Kept' : 'Not needed', tone: 'kept' };
  }
  if (task.state === 'running') {
    const quiet = quietSecs(task, now);
    return task.quiet || (quiet != null && quiet * 1000 >= quietWarnMs)
      ? { word: 'Quiet', tone: 'run', quietFor: Math.max(0, quiet ?? 0) }
      : { word: 'Working', tone: 'run' };
  }
  return FIXED[task.state] ?? { word: task.state, tone: 'wait' };
}

export type StateFilter = 'all' | 'working' | 'waiting' | 'blocked' | 'failed' | 'done';

export function filterOf(task: StateInput): Exclude<StateFilter, 'all'> {
  if (task.state === 'blocked') return 'blocked';
  switch (agentState(task).tone) {
    case 'run':
    case 'hold':
      return 'working';
    case 'bad':
      return 'failed';
    case 'wait':
      return 'waiting';
    default:
      return 'done';
  }
}

const COUNT_WORDS: Record<string, string> = {
  'Rate limit': 'waiting on a rate limit',
  'Out of quota': 'out of quota',
};

const COUNT_ORDER = ['Failed', 'Timed out', 'Stopped', 'Cut off', 'Blocked', 'Working', 'Retrying', 'Rate limit', 'Out of quota', 'Waiting', 'Done', 'Kept', 'Not needed'];

/** "2 failed, 1 blocked, 10 done". Trouble first. */
export function countText(tasks: readonly StateInput[], limit = Infinity): string {
  const counts = new Map<string, number>();
  for (const t of tasks) {
    const { word } = agentState(t);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const rank = (w: string) => (COUNT_ORDER.indexOf(w) + COUNT_ORDER.length + 1) % (COUNT_ORDER.length + 1);
  return [...counts]
    .sort(([a], [b]) => rank(a) - rank(b))
    .slice(0, limit)
    .map(([word, n]) => `${n} ${COUNT_WORDS[word] ?? word.toLowerCase()}`)
    .join(', ');
}
