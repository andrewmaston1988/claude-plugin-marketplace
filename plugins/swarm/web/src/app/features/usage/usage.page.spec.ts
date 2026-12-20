import { describe, expect, it } from 'vitest';
import { exhaustedLimitForTab, formatReset, pickLimit } from './usage.page';

describe('usage helpers', () => {
  it('falls back to weekly limit on session tab when provider only reports weekly (Cursor)', () => {
    const lim = pickLimit(
      { provider: 'cursor', limits: [{ kind: 'weekly', percent: 42, resetsAt: '2026-12-25T10:00:00Z' }] },
      false,
    );
    expect(lim?.percent).toBe(42);
  });

  it('applies exhausted span reach rule per tab', () => {
    const entry = {
      provider: 'claude',
      state: 'exhausted',
      limits: [
        { kind: 'session', percent: 100, resetsAt: '2026-12-20T01:00:00Z' },
        { kind: 'weekly_all', percent: 60, resetsAt: '2026-12-24T00:00:00Z' },
      ],
    };
    expect(exhaustedLimitForTab(entry, false)?.kind).toBe('session');
    expect(exhaustedLimitForTab(entry, true)).toBeNull();
  });

  it('formats reset as D/M when >= 6 days away and weekday otherwise', () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    expect(formatReset('2026-12-27T12:00:00Z', now)).toMatch(/^resets \d+\/\d+$/);
    expect(formatReset('2026-12-21T14:30:00Z', now)).toMatch(/^resets [A-Z][a-z]{2} \d{2}:\d{2}$/);
  });
});
