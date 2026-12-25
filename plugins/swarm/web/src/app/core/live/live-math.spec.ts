import { describe, expect, it } from 'vitest';
import {
  abortCounts,
  expandQuery,
  finishedSince,
  projectOrder,
  reconnectDelay,
  runEndMs,
  runEnded,
  runRowKey,
  shouldPoll,
  showAllRow,
} from './live-math';

describe('live-math', () => {
  it('abortCounts moves live states into aborted', () => {
    const out = abortCounts({ ok: 2, running: 1, pending: 3, retrying: 1, failed: 1 });
    expect(out).toEqual({ ok: 2, failed: 1, aborted: 5 });
  });

  it('tells runs of one name apart by their folder', () => {
    expect(runRowKey({ project: 'p', name: 'n', rootLabel: 'wsl' })).toBe('wsl/p/n');
    expect(runRowKey({ project: 'p', name: 'n' })).toBe('p/n');
  });

  it('handles expandQuery, showAllRow, shouldPoll, finishedSince, and projectOrder', () => {
    expect(expandQuery(['a', 'b c'])).toBe('?expand=a&expand=b%20c');
    expect(showAllRow('p', { open: true, total: 10, shown: 5, expanded: new Set() })).toBe(true);
    expect(shouldPoll({ name: 'runs' }, null)).toBe(true);
    expect(shouldPoll({ name: 'run', run: 'r1' }, { finishedMs: 123 })).toBe(false);
    expect(runEnded({ abortedMs: 10 })).toBe(true);
    expect(reconnectDelay(2)).toBe(4000);
    expect(runEndMs({ stoppedMs: 10 })).toBe(10);
    expect(runEndMs({})).toBeNull();

    const { finished } = finishedSince(new Map([['p/a', true]]), [
      { project: 'p', name: 'a', active: false, startedMs: 1, mtimeMs: 2, byState: {} },
    ]);
    expect(finished).toEqual(['a']);

    const order = projectOrder(
      new Map([
        ['old', [{ project: 'old', name: 'r1', active: false, startedMs: 1, mtimeMs: 10, byState: {} }]],
        ['live', [{ project: 'live', name: 'r2', active: true, startedMs: 5, mtimeMs: 5, byState: {} }]],
      ]),
    );
    expect(order).toEqual(['live', 'old']);
  });
});
