import { describe, expect, it } from 'vitest';
import { agentState, countText, isAgent, stateTone } from './agent-state';

describe('agentState', () => {
  it.each([
    [{ state: 'running' }, 'Working', 'run'],
    [{ state: 'retrying' }, 'Retrying', 'hold'],
    [{ state: 'rate-limited' }, 'Rate limit', 'hold'],
    [{ state: 'quota' }, 'Out of quota', 'hold'],
    [{ state: 'pending' }, 'Waiting', 'wait'],
    [{ state: 'ok' }, 'Done', 'done'],
    [{ state: 'skipped', durationMs: 485000 }, 'Kept', 'kept'],
    [{ state: 'skipped' }, 'Not needed', 'kept'],
    [{ state: 'failed' }, 'Failed', 'bad'],
    [{ state: 'failed:timeout' }, 'Timed out', 'bad'],
    [{ state: 'failed:stopped' }, 'Stopped', 'bad'],
    [{ state: 'aborted' }, 'Cut off', 'bad'],
    [{ state: 'blocked' }, 'Blocked', 'wait'],
    [{ state: 'something-new' }, 'something-new', 'wait'],
  ])('%o reads as %s', (task, word, tone) => {
    expect(agentState(task)).toMatchObject({ word, tone });
  });

  it('turns quiet only past the run limit', () => {
    const task = { state: 'running', lastEventMs: 1_000 };
    expect(agentState(task, 60_000, 60_000).word).toBe('Working');
    expect(agentState(task, 62_000, 60_000)).toEqual({ word: 'Quiet', tone: 'run', quietFor: 61 });
  });

  it('gives the older screens the same colour for a state', () => {
    expect(['ok', 'skipped', 'running', 'retrying', 'aborted', 'blocked', 'pending'].map(stateTone)).toEqual(['ok', 'ok', 'run', 'warn', 'bad', 'pend', 'pend']);
  });

  it('tells an agent from a step swarm runs itself', () => {
    expect([undefined, 'leaf', 'clone', 'child', 'digest', 'agentless', 'manifest'].map((kind) => isAgent({ kind }))).toEqual([true, true, true, true, false, false, false]);
  });

  it('counts trouble first', () => {
    const of = (state: string, n: number) => Array.from({ length: n }, () => ({ state }));
    expect(countText([...of('ok', 10), ...of('blocked', 1), ...of('failed', 2)])).toBe('2 failed, 1 blocked, 10 done');
  });
});
