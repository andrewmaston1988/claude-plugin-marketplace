import { describe, expect, it } from 'vitest';
import { RunDetail, TaskRow } from '../api/models';
import { runStatus } from '../live/agent-state';
import { HeldAnswer, answeredAgents, readAnswer, templateRun } from './template-run';

const run = (tasks: TaskRow[], more: Partial<RunDetail> = {}): RunDetail => ({ project: 'p', name: 'run-1', startedMs: 1, tasks, ...more });
const held = (id: string, attempt: string, answer: unknown): [string, HeldAnswer] => [id, { attempt, answer, error: null }];

describe('templateRun', () => {
  it('gives a plain task, every copy of a forEach and every agent inside a child run, and nothing else', () => {
    const tasks: TaskRow[] = [
      { id: 'plain', state: 'ok' },
      { id: 'plain-other', state: 'ok' },
      { id: 'each', state: 'ok', kind: 'forEach' },
      { id: 'each[0]', state: 'ok', kind: 'clone' },
      { id: 'each[1]', state: 'running', kind: 'clone' },
      { id: 'sub', state: 'ok', kind: 'manifest' },
      { id: 'sub~inner', state: 'ok', kind: 'child' },
      { id: 'subtle', state: 'ok' },
    ];
    const { agents } = templateRun(run(tasks), ['plain', 'each', 'sub'], new Map());
    expect(agents.map((a) => [a.id, a.task])).toEqual([['plain', 'plain'], ['each[0]', 'each'], ['each[1]', 'each'], ['sub~inner', 'sub']]);
  });

  it('gives every agent every field, null when not known', () => {
    const [agent] = templateRun(run([{ id: 'a', state: 'pending' }]), ['a'], new Map()).agents;
    expect(agent).toEqual({ id: 'a', task: 'a', state: 'waiting', word: 'Waiting', model: null, provider: null, startedMs: null, finishedMs: null, answer: null, error: null });
  });

  it('turns every engine state into one of five', () => {
    const states = ['ok', 'running', 'retrying', 'rate-limited', 'quota', 'pending', 'blocked', 'failed', 'failed:timeout', 'aborted', 'skipped', 'something-new'];
    const { agents } = templateRun(run(states.map((state, i) => ({ id: `a${i}`, state }))), states.map((_, i) => `a${i}`), new Map());
    expect(agents.map((a) => a.state)).toEqual(['done', 'working', 'working', 'working', 'working', 'waiting', 'blocked', 'failed', 'failed', 'failed', 'done', 'waiting']);
  });

  it('works out when an agent finished only once it has', () => {
    const row = { id: 'a', startedMs: 1000, durationMs: 500 };
    expect(templateRun(run([{ ...row, state: 'ok' }]), ['a'], new Map()).agents[0].finishedMs).toBe(1500);
    expect(templateRun(run([{ ...row, state: 'running' }]), ['a'], new Map()).agents[0].finishedMs).toBeNull();
  });

  it('drops the answer while an agent runs again, and does not give the old one for the new attempt', () => {
    const answers = new Map([held('a', '1000/500', 'old')]);
    const answer = (row: Partial<TaskRow>) => templateRun(run([{ id: 'a', state: 'ok', startedMs: 1000, durationMs: 500, ...row }]), ['a'], answers).agents[0].answer;
    expect(answer({})).toBe('old');
    expect(answer({ state: 'running' })).toBeNull();
    expect(answer({ startedMs: 9000 })).toBeNull();
  });

  it('asks only for agents that left a result', () => {
    const tasks: TaskRow[] = [
      { id: 'done', state: 'ok', startedMs: 1, durationMs: 2 },
      { id: 'failed', state: 'failed' },
      { id: 'kept', state: 'skipped', durationMs: 5 },
      { id: 'not-needed', state: 'skipped' },
      { id: 'blocked', state: 'blocked' },
      { id: 'running', state: 'running' },
    ];
    expect(answeredAgents(run(tasks), tasks.map((t) => t.id)).map((a) => a.id)).toEqual(['done', 'failed', 'kept']);
  });
});

describe('readAnswer', () => {
  it("gives a failed agent's reason from its error, then its text, then its code", () => {
    const failed = { ok: false, output: 'No tools left', error: 'timed out', errorCode: 'LEAF_TIMEOUT' };
    expect(readAnswer(failed)).toEqual({ answer: null, error: 'timed out' });
    expect(readAnswer({ ...failed, error: undefined })).toEqual({ answer: null, error: 'No tools left' });
    expect(readAnswer({ ...failed, error: undefined, output: null })).toEqual({ answer: null, error: 'leaf timeout' });
  });

  it('keeps the JSON a failed agent left, and gives a good one no error', () => {
    expect(readAnswer({ ok: false, output: '{"a":1}', errorCode: 'BAD_CHECK' })).toEqual({ answer: { a: 1 }, error: 'bad check' });
    expect(readAnswer({ ok: true, output: 'fine' })).toEqual({ answer: 'fine', error: null });
  });
});

describe('runStatus', () => {
  it('knows a running, finished, failed, stopped and cut-off run, and templates get the same', () => {
    const ok: TaskRow[] = [{ id: 'a', state: 'ok' }];
    const cases: [RunDetail, string][] = [
      [run([{ id: 'a', state: 'running' }]), 'running'],
      [run(ok, { finishedMs: 9 }), 'finished'],
      [run([{ id: 'a', state: 'failed' }], { finishedMs: 9 }), 'failed'],
      [run([{ id: 'a', state: 'blocked' }], { finishedMs: 9 }), 'failed'],
      [run([{ id: 'a', state: 'quota' }], { finishedMs: 9 }), 'failed'],
      [run(ok, { stoppedMs: 9 }), 'stopped'],
      [run(ok, { abortedMs: 9 }), 'cut off'],
    ];
    for (const [r, state] of cases) {
      expect(runStatus(r).state).toBe(state);
      expect(templateRun(r, ['a'], new Map()).state).toBe(state);
    }
  });
});
