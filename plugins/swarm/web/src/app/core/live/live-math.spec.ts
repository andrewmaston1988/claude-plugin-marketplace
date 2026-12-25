import { describe, expect, it } from 'vitest';
import {
  PROVIDER_KEY,
  STATE_GLYPH,
  abortCounts,
  agoText,
  baseModel,
  expandQuery,
  finishedSince,
  fmtDur,
  fmtMult,
  fmtTok,
  projectOrder,
  reconnectDelay,
  runEndMs,
  runEnded,
  runRowKey,
  runState,
  shouldPoll,
  showAllRow,
  workTokens,
} from './live-math';

describe('live-math', () => {
  it('workTokens excludes cacheRead and sums input + output + cacheCreation', () => {
    expect(workTokens(null)).toBe(0);
    expect(workTokens(4200)).toBe(4200);
    expect(workTokens({ input: 100, output: 50, cacheCreation: 25, cacheRead: 99999 })).toBe(175);
    expect(workTokens({ total: 500 })).toBe(500);
  });

  it('abortCounts moves live states into aborted', () => {
    const out = abortCounts({ ok: 2, running: 1, pending: 3, retrying: 1, failed: 1 });
    expect(out).toEqual({ ok: 2, failed: 1, aborted: 5 });
  });

  it('runState classifies active, warn, bad, and ok runs', () => {
    expect(runState({ active: true, byState: { running: 2 } })).toBe('run');
    expect(runState({ active: true, byState: { 'rate-limited': 1 } })).toBe('warn');
    expect(runState({ active: false, aborted: true, byState: { ok: 2 } })).toBe('bad');
    expect(runState({ active: false, byState: { ok: 3 } })).toBe('ok');
  });

  it('PROVIDER_KEY maps anthropic to claude and runRowKey prefixes rootLabel', () => {
    expect(PROVIDER_KEY('anthropic')).toBe('claude');
    expect(PROVIDER_KEY('Claude')).toBe('claude');
    expect(PROVIDER_KEY('openai')).toBe('codex');
    expect(runRowKey({ project: 'p', name: 'n', rootLabel: 'wsl' })).toBe('wsl/p/n');
    expect(runRowKey({ project: 'p', name: 'n' })).toBe('p/n');
  });

  it('STATE_GLYPH has a sign for each state', () => {
    expect(STATE_GLYPH['retrying']).toBe('↻');
    expect(STATE_GLYPH['quota']).toBe('⏳');
    expect(STATE_GLYPH['blocked']).toBe('⊘');
  });

  it('formats durations, tokens, multipliers, and relative ages', () => {
    expect(fmtDur(65_000)).toBe('01:05');
    expect(fmtDur(3_660_000)).toBe('1h01');
    expect(fmtTok(1_500_000)).toBe('1.5M');
    expect(fmtTok(14_200)).toBe('14k');
    expect(fmtMult(2.34)).toBe('2.3×');
    expect(fmtMult(12.4)).toBe('12×');
    expect(agoText(1000, 31_000)).toBe('30s ago');
  });

  it('handles expandQuery, showAllRow, shouldPoll, finishedSince, and projectOrder', () => {
    expect(expandQuery(['a', 'b c'])).toBe('?expand=a&expand=b%20c');
    expect(showAllRow('p', { open: true, total: 10, shown: 5, expanded: new Set() })).toBe(true);
    expect(shouldPoll({ name: 'runs' }, null)).toBe(true);
    expect(shouldPoll({ name: 'run', run: 'r1' }, { finishedMs: 123 })).toBe(false);
    expect(runEnded({ abortedMs: 10 })).toBe(true);
    expect(reconnectDelay(2)).toBe(4000);
    expect(['mimo-v2.6-pro:cloud', 'flash:1017-cloud', 'glm-cloud', 'claude-opus-5-6'].map(baseModel)).toEqual(['mimo-v2.6-pro', 'flash', 'glm', 'claude-opus-5-6']);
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
