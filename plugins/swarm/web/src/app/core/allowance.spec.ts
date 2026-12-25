import { describe, expect, it } from 'vitest';
import { UsageEntry } from './api/models';
import { allowanceRows, exhaustedLimitForTab, formatReset } from './allowance';

const NOW = Date.parse('2026-12-25T10:00:00Z');
const row = (u: Partial<UsageEntry>) => allowanceRows({ usages: [{ provider: 'claude', state: 'ok', ...u }] }, NOW)[0];
const session = { kind: 'session', percent: 10, resetsAt: '2026-12-25T12:00:00Z' };
const weekly = { kind: 'weekly', percent: 80, resetsAt: '2026-12-26T08:00:00Z' };

describe('allowance', () => {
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

  it('gives a reset six or more days away as day and month, and a nearer one as weekday and time', () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    expect(formatReset('2026-12-27T12:00:00Z', now)).toMatch(/^resets \d{1,2} [A-Z][a-z]{2}$/);
    expect(formatReset('2026-12-21T14:30:00Z', now)).toMatch(/^resets [A-Z][a-z]{2} \d{2}:\d{2}$/);
  });

  it('gives what is left of the week and of the session, and warns when little is', () => {
    expect(row({ limits: [session, weekly] })).toMatchObject({ week: { left: 20, tone: 'bad' }, session: { left: 90, tone: 'ok' }, note: '', readAgo: '' });
    expect(row({ limits: [{ ...weekly, percent: 60 }] }).week?.tone).toBe('warn');
  });

  it('shows a missing session limit as missing, not as the weekly one', () => {
    expect(row({ limits: [weekly] })).toMatchObject({ week: { left: 20 }, session: null });
  });

  it('brings the session to nothing when the week is used up', () => {
    const used = row({ state: 'exhausted', limits: [{ ...weekly, percent: 100 }, { ...session, percent: 0 }] });
    expect(used.session).toMatchObject({ left: 0, tone: 'bad', reset: used.week?.reset });
    expect(row({ state: 'exhausted', limits: [{ ...session, percent: 100 }, weekly] }).week?.left).toBe(20);
  });

  it('names a limit that covers one model', () => {
    const one = row({ limits: [session, { ...weekly, kind: 'weekly_all' }, { kind: 'weekly_scoped', percent: 0, scope: 'Fable' }] });
    expect(one.scoped).toMatchObject([{ name: 'Fable', left: 100 }]);
    expect(one.week?.left).toBe(20);
  });

  it("shows limits that all have a name as the account's, once", () => {
    const codex = row({ limits: [{ ...session, scope: 'codex' }, { ...weekly, scope: 'codex' }] });
    expect(codex).toMatchObject({ week: { left: 20 }, session: { left: 90 }, scoped: [] });
  });

  it('keeps a provider that could not be read, with the reason', () => {
    const rows = allowanceRows({ usages: [{ provider: 'cursor', state: 'unknown', reason: 'not signed in', refresh: 'Run cursor-agent login' }, { provider: 'claude', state: 'ok', limits: [weekly] }], errors: { codex: 'timed out' } }, NOW);
    expect(rows.map((r) => [r.provider, r.note])).toEqual([
      ['claude', ''],
      ['codex', 'Could not be read: timed out.'],
      ['cursor', 'Could not be read: not signed in. Run cursor-agent login.'],
    ]);
  });

  it('puts the provider with least left this week first', () => {
    const at = (provider: string, percent: number): UsageEntry => ({ provider, state: 'ok', limits: [{ kind: 'weekly', percent }] });
    expect(allowanceRows({ usages: [at('claude', 10), at('codex', 95), at('ollama', 50)] }, NOW).map((r) => r.provider)).toEqual(['codex', 'ollama', 'claude']);
  });

  it('says how old a held reading is', () => {
    expect(row({ state: 'stale', fetchedAt: NOW - 7_200_000, limits: [weekly] }).readAgo).toBe('Read 2 h ago');
  });
});
