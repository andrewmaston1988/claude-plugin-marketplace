import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalyticsState } from './analytics.state';

describe('AnalyticsState', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  const perf = () => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    const http = TestBed.inject(HttpTestingController);
    return { state: TestBed.inject(AnalyticsState), ask: (domain: string) => http.expectOne((r) => r.url === '/api/perf' && r.params.get('domain') === domain), http };
  };

  it('keeps the later kind of work when the earlier answer comes last', () => {
    const { state, ask, http } = perf();
    state.loadPerf('x');
    const x = ask('x');
    state.loadPerf('y');
    ask('y').flush({ lines: 2 });
    x.flush({ lines: 1 });
    expect([state.perf()?.lines, state.perfDomain()]).toEqual([2, 'y']);

    state.loadPerf('x');
    ask('x').flush({ lines: 1 });
    state.loadPerf('y');
    const y = ask('y');
    state.loadPerf('x');
    http.expectNone((r) => r.url === '/api/perf');
    y.flush({ lines: 2 });
    expect([state.perf()?.lines, state.perfDomain()]).toEqual([1, 'x']);
  });

  it('asks again after a minute, also when the last answer came from the cache', () => {
    vi.useFakeTimers();
    try {
      const { state, ask } = perf();
      state.loadPerf('x');
      ask('x').flush({ lines: 1 });
      state.loadPerf('x');
      vi.advanceTimersByTime(61_000);
      state.loadPerf('x');
      ask('x').flush({ lines: 3 });
      expect(state.perf()?.lines).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the error of the kind of work asked for, and not a late one for another', () => {
    const { state, ask } = perf();
    state.loadPerf('x');
    const x = ask('x');
    state.loadPerf('y');
    ask('y').flush({ lines: 2 });
    x.flush('no', { status: 500, statusText: 'no' });
    expect(state.perfError()).toBeNull();
    state.loadPerf('z');
    expect(state.perfWantedDomain()).toBe('z');
    ask('z').flush('no', { status: 500, statusText: 'no' });
    expect(state.perfError()).toBe('The dashboard had a problem (500).');
    state.loadPerf('y');
    expect(state.perfError()).toBeNull();
  });

  it('paints cached usage first, fans out per-provider live refreshes, and clears each spinner independently', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const state = TestBed.inject(AnalyticsState);
    const http = TestBed.inject(HttpTestingController);

    state.loadUsage();
    state.loadUsage(); // in-flight duplicate suppressed
    const cachedReq = http.expectOne('/api/usage?cached=1');
    cachedReq.flush({
      usages: [
        { provider: 'anthropic', state: 'stale', limits: [{ kind: 'weekly_all', percent: 25 }] },
        { provider: 'codex', state: 'stale', limits: [{ kind: 'session', percent: 100 }] },
      ],
    });

    // Cache painted immediately; both providers are now refreshing in parallel
    expect(state.usage()?.usages?.[0].provider).toBe('claude');
    expect(state.refreshingProviders().has('claude')).toBe(true);
    expect(state.refreshingProviders().has('codex')).toBe(true);

    const claudeReq = http.expectOne('/api/usage?provider=claude');
    const codexReq = http.expectOne('/api/usage?provider=codex');

    // Codex answers first — its tile updates and spinner clears while Claude is still refreshing
    codexReq.flush({
      usages: [{ provider: 'codex', state: 'ok', limits: [{ kind: 'session', percent: 0 }] }],
    });
    expect(state.refreshingProviders().has('codex')).toBe(false);
    expect(state.refreshingProviders().has('claude')).toBe(true);
    expect(state.usage()?.usages?.find((u) => u.provider === 'codex')?.state).toBe('ok');

    // Claude answers second
    claudeReq.flush({
      usages: [{ provider: 'anthropic', state: 'ok', limits: [{ kind: 'weekly_all', percent: 30 }] }],
    });
    expect(state.refreshingProviders().size).toBe(0);
    expect(state.usage()?.usages?.find((u) => u.provider === 'claude')?.limits?.[0].percent).toBe(30);
    expect(localStorage.getItem('swarm.cache:/api/usage')).toContain('"claude"');

    // Within 60s TTL, non-forced load triggers no new HTTP request.
    state.loadUsage();
    http.expectNone('/api/usage?cached=1');

    // Forced load (from polling) triggers a fresh cached + per-provider pass.
    state.loadUsage(true);
    const forced = http.expectOne('/api/usage?cached=1');
    forced.flush({ usages: [] });
  });

  it('marks held usage older than 5 minutes as stale on startup', () => {
    localStorage.setItem(
      'swarm.cache:/api/usage',
      JSON.stringify({
        at: Date.now() - 360_000,
        data: { usages: [{ provider: 'anthropic', state: 'ok', limits: [] }] },
      }),
    );

    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const state = TestBed.inject(AnalyticsState);
    expect(state.usage()?.usages?.[0].provider).toBe('claude');
    expect(state.usage()?.usages?.[0].state).toBe('stale');
  });

  it('asks once while an answer is on its way', () => {
    const { state, http } = perf();
    state.loadPerf('x');
    state.loadPerf('x', true);
    expect(http.match(() => true)).toHaveLength(1);
  });
});
