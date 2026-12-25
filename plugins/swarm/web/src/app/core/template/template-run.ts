import { LeafAnswer, RunDetail, TaskRow } from '../api/models';
import { RunState, StateFilter, agentState, filterOf, isAgent, modelOf, runStatus } from '../live/agent-state';
import { answerOf } from '../results/answer-parts';

/** What a template is given. Fields may be added; none is ever removed or renamed, because saved templates never change. */
export interface TemplateAgent {
  id: string;
  /** The id in the template's `reads` this agent belongs to. */
  task: string;
  state: Exclude<StateFilter, 'all'>;
  word: string;
  model: string | null;
  provider: string | null;
  startedMs: number | null;
  finishedMs: number | null;
  answer: unknown;
  error: string | null;
}

export interface TemplateRun {
  name: string;
  state: RunState;
  agents: TemplateAgent[];
}

export interface ReadAnswer {
  answer: unknown;
  error: string | null;
}

/** An answer belongs to one attempt; an agent that runs again gets a new mark. */
export interface HeldAnswer extends ReadAnswer {
  attempt: string;
}

const attemptOf = (t: TaskRow) => `${t.startedMs ?? ''}/${t.durationMs ?? ''}`;

/** A `forEach` names its copies `task[0]`, a child run its agents `task~id`. */
const taskOf = (t: TaskRow, reads: readonly string[]) =>
  reads.find((id) => t.id === id || (isAgent(t) && (t.id.startsWith(`${id}[`) || t.id.startsWith(`${id}~`))));

const isGroup = (t: TaskRow) => ['forEach', 'container', 'manifest'].includes(t.kind ?? '');

function readAgents(run: RunDetail, reads: readonly string[]): { row: TaskRow; task: string }[] {
  return run.tasks.flatMap((row) => {
    const task = isGroup(row) ? undefined : taskOf(row, reads);
    return task === undefined ? [] : [{ row, task }];
  });
}

/** The agents that ended with a stored result. One whose condition was false ran nothing and has none. */
export function answeredAgents(run: RunDetail, reads: readonly string[]): { id: string; attempt: string }[] {
  return readAgents(run, reads)
    .filter(({ row }) => filterOf(row) === 'failed' || (filterOf(row) === 'done' && agentState(row).word !== 'Not needed'))
    .map(({ row }) => ({ id: row.id, attempt: attemptOf(row) }));
}

export function readAnswer(stored: LeafAnswer): ReadAnswer {
  const answer = answerOf(stored);
  if (stored.ok) return { answer, error: null };
  const json = answer !== null && typeof answer === 'object';
  const reason = stored.error || (json ? '' : String(answer ?? '')) || (stored.errorCode ?? '').replaceAll('_', ' ').toLowerCase();
  return { answer: json ? answer : null, error: reason || null };
}

export function templateRun(run: RunDetail, reads: readonly string[], answers: ReadonlyMap<string, HeldAnswer>): TemplateRun {
  return {
    name: run.name,
    state: runStatus(run).state,
    agents: readAgents(run, reads).map(({ row, task }) => {
      const state = filterOf(row);
      const ended = state === 'done' || state === 'failed';
      const held = answers.get(row.id);
      const own = ended && held?.attempt === attemptOf(row) ? held : null;
      return {
        id: row.id,
        task,
        state,
        word: agentState(row).word,
        model: modelOf(row) || null,
        provider: row.provider ?? null,
        startedMs: row.startedMs ?? null,
        finishedMs: ended && row.startedMs != null && row.durationMs != null ? row.startedMs + row.durationMs : null,
        answer: own?.answer ?? null,
        error: own?.error ?? null,
      };
    }),
  };
}
