import { RunDetail, TaskRow } from '../api/models';
import { quietSecs, runEnded } from './live-math';

/** How long without a sign of life counts as quiet, when the run does not say. */
const QUIET_WARN_MS = 60_000;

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
  blocked: { word: 'Blocked', tone: 'bad' },
  failed: { word: 'Failed', tone: 'bad' },
  'failed:timeout': { word: 'Timed out', tone: 'bad' },
  'failed:stopped': { word: 'Stopped', tone: 'bad' },
  aborted: { word: 'Cut off', tone: 'bad' },
};

export type StateInput = Pick<TaskRow, 'state' | 'durationMs' | 'lastEventMs' | 'quiet'>;

/** The engine writes `skipped` both for work kept from an earlier attempt, which has a duration, and for a false condition, which has none. */
export const ranNothing = (task: StateInput): boolean => task.state === 'skipped' && !task.durationMs;

export function agentState(task: StateInput, now = 0, quietWarnMs?: number | null): AgentState {
  if (task.state === 'skipped') {
    return { word: ranNothing(task) ? 'Not needed' : 'Kept', tone: 'kept' };
  }
  if (task.state === 'running') {
    const quiet = quietSecs(task, now);
    return task.quiet || (quiet != null && quiet * 1000 >= (quietWarnMs ?? QUIET_WARN_MS))
      ? { word: 'Quiet', tone: 'run', quietFor: Math.max(0, quiet ?? 0) }
      : { word: 'Working', tone: 'run' };
  }
  return FIXED[task.state] ?? { word: task.state, tone: 'wait' };
}

const OLD_TONES: Record<Tone, 'ok' | 'run' | 'warn' | 'bad' | 'pend'> = { done: 'ok', kept: 'ok', run: 'run', hold: 'warn', wait: 'pend', bad: 'bad' };

/** The colour names the older screens style by. */
export const stateTone = (state: string) => OLD_TONES[agentState({ state }).tone];

const STEP_KINDS = new Set(['digest', 'agentless', 'manifest', 'forEach', 'container']);

/** An agent somebody wrote a prompt for, not a step swarm runs itself. */
export const isAgent = (t: Pick<TaskRow, 'kind'>): boolean => !STEP_KINDS.has(t.kind ?? '');

/** Empty for a step without an agent, which carries a word such as "integrate" where a model would be. */
export const modelOf = (t: Pick<TaskRow, 'kind' | 'model'>): string => (t.kind === 'agentless' ? '' : (t.model ?? ''));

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

export type RunState = 'running' | 'finished' | 'failed' | 'stopped' | 'cut off';

export interface RunStatus {
  state: RunState;
  tone: Tone;
  word: string;
}

/** The run's one state, for the run screen and for templates. */
export function runStatus(run: Pick<RunDetail, 'tasks' | 'finishedMs' | 'stoppedMs' | 'abortedMs'>): RunStatus {
  if (run.stoppedMs) return { state: 'stopped', tone: 'bad', word: 'Stopped by hand' };
  if (run.abortedMs) return { state: 'cut off', tone: 'bad', word: 'Cut off: swarm stopped running' };
  if (!runEnded(run)) return { state: 'running', tone: 'run', word: 'Running' };
  // Blocked, or left waiting for a limit, is work that was not done.
  return run.tasks.some((t) => ['failed', 'blocked', 'working'].includes(filterOf(t)))
    ? { state: 'failed', tone: 'bad', word: 'Finished with failures' }
    : { state: 'finished', tone: 'done', word: 'Finished' };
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
