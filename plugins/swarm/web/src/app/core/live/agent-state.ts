import { RunDetail, RunSummary, TaskRow } from '../api/models';
import { abortCounts, quietSecs, runEnded } from './live-math';

/** How long without a sign of life counts as quiet, when the run does not say. */
const QUIET_WARN_MS = 60_000;

export type Tone = 'done' | 'run' | 'hold' | 'wait' | 'skip' | 'bad';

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

/** Current runs write `ok` for reused work; `skipped` with a `durationMs` is a compatibility fallback for legacy `run.log` files, while a false `when` guard has none. */
export const ranNothing = (task: StateInput): boolean => task.state === 'skipped' && !task.durationMs;

export function agentState(task: StateInput, now = 0, quietWarnMs?: number | null): AgentState {
  if (task.state === 'skipped') {
    return ranNothing(task) ? { word: 'Not needed', tone: 'skip' } : { word: 'Done', tone: 'done' };
  }
  if (task.state === 'running') {
    const quiet = quietSecs(task, now);
    return task.quiet || (quiet != null && quiet * 1000 >= (quietWarnMs ?? QUIET_WARN_MS))
      ? { word: 'Quiet', tone: 'run', quietFor: Math.max(0, quiet ?? 0) }
      : { word: 'Working', tone: 'run' };
  }
  return FIXED[task.state] ?? { word: task.state, tone: 'wait' };
}

const STEP_KINDS = new Set(['digest', 'agentless', 'manifest', 'forEach', 'container']);

/** An agent somebody wrote a prompt for, not a step swarm runs itself. */
export const isAgent = (t: Pick<TaskRow, 'kind'>): boolean => !STEP_KINDS.has(t.kind ?? '');

/** The agents it waits for. A manifest may use either name, and the engine reads both. */
export const runsAfter = (t: Pick<TaskRow, 'after' | 'dependsOn'> | null | undefined): string[] => [...new Set([...(t?.after ?? []), ...(t?.dependsOn ?? [])])];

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

/** Blocked, or left waiting for a limit when the run ended, is work that was not done. */
const undone = (task: StateInput): boolean => ['failed', 'blocked', 'working'].includes(filterOf(task));

function statusOf(run: { stopped: boolean; cutOff: boolean; ended: boolean; anyUndone: boolean }): RunStatus {
  if (run.stopped) return { state: 'stopped', tone: 'bad', word: 'Stopped by hand' };
  if (run.cutOff) return { state: 'cut off', tone: 'bad', word: 'Cut off: swarm stopped running' };
  if (!run.ended) return { state: 'running', tone: 'run', word: 'Running' };
  return run.anyUndone ? { state: 'failed', tone: 'bad', word: 'Finished with failures' } : { state: 'finished', tone: 'done', word: 'Finished' };
}

/** The run's one state, for the run screen and for templates. */
export const runStatus = (run: Pick<RunDetail, 'tasks' | 'finishedMs' | 'stoppedMs' | 'abortedMs'>): RunStatus =>
  statusOf({ stopped: !!run.stoppedMs, cutOff: !!run.abortedMs, ended: runEnded(run), anyUndone: run.tasks.some(undone) });

/** The same for a run in a list, which has totals and no agents. */
export const summaryStatus = (run: Pick<RunSummary, 'active' | 'stopped' | 'aborted' | 'byState'>): RunStatus =>
  statusOf({
    stopped: !!run.stopped,
    cutOff: !!run.aborted,
    ended: !run.active,
    anyUndone: Object.entries(run.byState).some(([state, n]) => n > 0 && undone({ state })),
  });

export interface StateCount {
  word: string;
  tone: Tone;
  n: number;
}

const COUNT_WORDS: Record<string, string> = {
  'Rate limit': 'waiting on a rate limit',
  'Out of quota': 'out of quota',
};

const COUNT_ORDER = ['Failed', 'Timed out', 'Stopped', 'Cut off', 'Blocked', 'Working', 'Retrying', 'Rate limit', 'Out of quota', 'Waiting', 'Done', 'Skipped', 'Not needed'];

/** One entry for each word, trouble first. */
function counted(states: readonly (AgentState & { n: number })[]): StateCount[] {
  const counts = new Map<string, StateCount>();
  for (const { word, tone, n } of states) counts.set(word, { word, tone, n: n + (counts.get(word)?.n ?? 0) });
  const rank = (w: string) => (COUNT_ORDER.indexOf(w) + COUNT_ORDER.length + 1) % (COUNT_ORDER.length + 1);
  return [...counts.values()].sort((a, b) => rank(a.word) - rank(b.word)).map((c) => ({ ...c, word: COUNT_WORDS[c.word] ?? c.word.toLowerCase() }));
}

/** "2 failed, 1 blocked, 10 done". */
export const countText = (tasks: readonly StateInput[], limit = Infinity): string => countWords(counted(tasks.map((t) => ({ ...agentState(t), n: 1 }))), limit);

export const countWords = (counts: readonly StateCount[], limit = Infinity): string =>
  counts.slice(0, limit).map((c) => `${c.n} ${c.word}`).join(', ');

/** The totals of a run in a list. Only its agents could say whether skipped work was reused or not needed. */
export function stateCounts(byState: Record<string, number>, cutShort: boolean): StateCount[] {
  const states = Object.entries(cutShort ? abortCounts(byState) : byState).filter(([, n]) => n > 0);
  return counted(states.map(([state, n]) => ({ ...(state === 'skipped' ? { word: 'Skipped', tone: 'skip' as const } : agentState({ state })), n })));
}
