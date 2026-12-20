import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AnalyticsState } from './analytics.state';

describe('AnalyticsState', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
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
});
