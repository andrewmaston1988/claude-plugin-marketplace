import { describe, expect, it } from 'vitest';
import { TaskRow } from '../api/models';
import { agentState, countText, countWords, isAgent, runStatus, runsAfter, stateCounts, summaryStatus } from './agent-state';

it('reads what an agent waits for under either name, or both', () => {
  expect([{ after: ['a'] }, { dependsOn: ['b'] }, { after: ['a', 'b'], dependsOn: ['b', 'c'] }, {}, null].map(runsAfter)).toEqual([['a'], ['b'], ['a', 'b', 'c'], [], []]);
});

describe('agentState', () => {
  it.each([
    [{ state: 'running' }, 'Working', 'run'],
    [{ state: 'retrying' }, 'Retrying', 'hold'],
    [{ state: 'rate-limited' }, 'Rate limit', 'hold'],
    [{ state: 'quota' }, 'Out of quota', 'hold'],
    [{ state: 'pending' }, 'Waiting', 'wait'],
    [{ state: 'ok' }, 'Done', 'done'],
    [{ state: 'skipped', durationMs: 485000 }, 'Done', 'done'],
    [{ state: 'skipped' }, 'Not needed', 'skip'],
    [{ state: 'failed' }, 'Failed', 'bad'],
    [{ state: 'failed:timeout' }, 'Timed out', 'bad'],
    [{ state: 'failed:stopped' }, 'Stopped', 'bad'],
    [{ state: 'aborted' }, 'Cut off', 'bad'],
    [{ state: 'blocked' }, 'Blocked', 'bad'],
    [{ state: 'something-new' }, 'something-new', 'wait'],
  ])('%o reads as %s', (task, word, tone) => {
    expect(agentState(task)).toMatchObject({ word, tone });
  });

  it('turns quiet only past the run limit', () => {
    const task = { state: 'running', lastEventMs: 1_000 };
    expect(agentState(task, 60_000, 60_000).word).toBe('Working');
    expect(agentState(task, 62_000, 60_000)).toEqual({ word: 'Quiet', tone: 'run', quietFor: 61 });
  });

  it('tells an agent from a step swarm runs itself', () => {
    expect([undefined, 'leaf', 'clone', 'child', 'digest', 'agentless', 'manifest'].map((kind) => isAgent({ kind }))).toEqual([true, true, true, true, false, false, false]);
  });

  it('counts trouble first', () => {
    const of = (state: string, n: number) => Array.from({ length: n }, () => ({ state }));
    expect(countText([...of('ok', 10), ...of('blocked', 1), ...of('failed', 2)])).toBe('2 failed, 1 blocked, 10 done');
  });

  it.each([
    ['Running', { running: 1, failed: 1 }, { active: true }, {}],
    ['Finished', { ok: 2, skipped: 1, pending: 0, failed: 0 }, {}, { finishedMs: 1 }],
    ['Finished with failures', { ok: 1, failed: 1 }, {}, { finishedMs: 1 }],
    ['Finished with failures', { ok: 1, 'failed:timeout': 1 }, {}, { finishedMs: 1 }],
    ['Finished with failures', { ok: 1, blocked: 1 }, {}, { finishedMs: 1 }],
    ['Finished with failures', { ok: 1, 'rate-limited': 1 }, {}, { finishedMs: 1 }],
    ['Stopped by hand', { ok: 1 }, { stopped: true }, { stoppedMs: 1 }],
    ['Cut off: swarm stopped running', { ok: 1 }, { aborted: true }, { abortedMs: 1 }],
  ])('says "%s" of %o in a list and on its own page', (word, byState, inList, onPage) => {
    const tasks = Object.entries(byState).flatMap(([state, n]) => Array.from({ length: n }, () => ({ state }))) as TaskRow[];
    expect(summaryStatus({ active: false, byState, ...inList }).word).toBe(word);
    expect(runStatus({ tasks, ...onPage }).word).toBe(word);
  });

  it('counts live states of a stopped run as cut off, and of a finished one as they are', () => {
    const byState = { ok: 3, running: 2, pending: 1, 'failed:timeout': 1, failed: 0 };
    expect(countWords(stateCounts(byState, true))).toBe('1 timed out, 3 cut off, 3 done');
    expect(countWords(stateCounts(byState, false))).toBe('1 timed out, 2 working, 1 waiting, 3 done');
  });

  it('counts reused agents with done, keeps not needed apart on the run screen, and says skipped in a list', () => {
    expect(countText([{ state: 'ok' }, { state: 'skipped', durationMs: 5 }, { state: 'skipped' }])).toBe('2 done, 1 not needed');
    expect(countWords(stateCounts({ skipped: 2 }, false))).toBe('2 skipped');
  });
});
