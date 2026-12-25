import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageResponse } from '../../core/api/models';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { UsagePage } from './usage.page';

const NOW = Date.parse('2026-12-25T10:00:00Z');

describe('Allowance', () => {
  const state = { usage: signal<UsageResponse | null>(null), usageError: signal<string | null>(null), refreshingProviders: signal<ReadonlySet<string>>(new Set()), loadUsage: vi.fn() };
  beforeEach(() => {
    state.usage.set(null);
    state.usageError.set(null);
    state.refreshingProviders.set(new Set());
    state.loadUsage.mockClear();
    TestBed.configureTestingModule({
      providers: [
        { provide: AnalyticsState, useValue: state },
        { provide: EstateState, useValue: { nowMs: signal(NOW), usagePollMs: signal(60_000) } },
      ],
    });
  });
  const show = (usage?: UsageResponse) => {
    if (usage) state.usage.set(usage);
    const fixture = TestBed.createComponent(UsagePage);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    return { el, text: () => el.textContent!.replace(/\s+/g, ' ').trim(), rows: () => [...el.querySelectorAll('section > ul > li')].map((li) => li.textContent!.replace(/\s+/g, ' ').trim()) };
  };
  const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

  it('shows the week and the session of each provider, the one with least left first', () => {
    const page = show({ usages: [
      { provider: 'claude', state: 'ok', limits: [{ kind: 'weekly', percent: 30 }, { kind: 'session', percent: 90 }] },
      { provider: 'ollama', state: 'ok', limits: [{ kind: 'weekly', percent: 70 }] },
    ] } as UsageResponse);
    expect(page.rows()).toEqual(['Ollama This week 30% left This session No session limit', 'Claude This week 70% left This session 10% left']);
    expect([...page.el.querySelectorAll('b')].map((b) => b.className)).toEqual(['warn', 'ok', 'bad']);
    expect(state.loadUsage).toHaveBeenCalledTimes(1);
  });

  it('names a limit on one model, and says how old a reading is', () => {
    const page = show({ usages: [{ provider: 'claude', state: 'stale', asOf: at(120), limits: [{ kind: 'weekly', percent: 30 }, { kind: 'weekly_opus', scope: 'Opus', percent: 85 }] }] } as UsageResponse);
    expect(page.rows()[0]).toMatch(/^Claude Read 2 ?h ago/);
    expect(page.el.querySelector('.scoped')!.textContent).toContain('Opus 15% left');
  });

  it('keeps a provider that could not be read, with the reason and no bars', () => {
    const page = show({ usages: [], errors: { codex: 'not signed in' } } as unknown as UsageResponse);
    expect(page.rows()).toEqual(['Codex Could not be read: not signed in.']);
    expect(page.el.querySelector('swarm-meter')).toBeNull();
  });

  it('says which reading is under way', () => {
    state.refreshingProviders.set(new Set(['claude']));
    expect(show({ usages: [{ provider: 'claude', state: 'ok', limits: [{ kind: 'weekly', percent: 1 }] }] } as UsageResponse).rows()[0]).toContain('Reading now');
  });

  it('has words for no answer, a failure and nothing yet, and can try again', () => {
    expect(show().el.querySelector('swarm-skeleton')).toBeTruthy();
    expect(show({ usages: [] } as UsageResponse).text()).toContain('No allowances yet');
    state.usage.set(null);
    state.usageError.set('The dashboard server did not answer.');
    const page = show();
    expect(page.text()).toContain('Could not read the allowances');
    page.el.querySelector('button')!.click();
    expect(state.loadUsage).toHaveBeenLastCalledWith(true);
  });
});
