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

  it('deduplicates repeated loads within TTL and normalizes anthropic -> claude in cached usage', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const state = TestBed.inject(AnalyticsState);
    const http = TestBed.inject(HttpTestingController);

    state.loadUsage();
    state.loadUsage(); // in-flight duplicate suppressed
    const req = http.expectOne('/api/usage');
    req.flush({
      usages: [{ provider: 'anthropic', state: 'ok', limits: [{ kind: 'weekly_all', percent: 25 }] }],
    });

    expect(state.usage()?.usages?.[0].provider).toBe('claude');
    expect(localStorage.getItem('swarm.cache:/api/usage')).toContain('"claude"');

    // Within 60s TTL, non-forced load triggers no new HTTP request.
    state.loadUsage();
    http.expectNone('/api/usage');

    // Forced load (from polling) triggers a fresh request.
    state.loadUsage(true);
    const forced = http.expectOne('/api/usage');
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
