import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SseMessage, SseService } from '../core/live/sse.service';
import { EstateState } from './estate.state';
import { RunDetailState } from './run-detail.state';

describe('RunDetailState', () => {
  const events$ = new Subject<SseMessage>();
  const reconnected$ = new Subject<void>();

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('re-subscribes after stop(), isolates same-named runs across projects, and single-flights SSE ticks', () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: SseService,
          useValue: { connect: () => {}, events$: events$.asObservable(), reconnected$: reconnected$.asObservable() },
        },
      ],
    });

    const state = TestBed.inject(RunDetailState);
    const http = TestBed.inject(HttpTestingController);

    state.watch('proj-a', 'sweep-1');
    // Overlapping SSE ticks while initial request is in flight must not spawn parallel fetches.
    events$.next({ event: 'run', data: '{}' });
    events$.next({ event: 'runs', data: '{}' });
    const reqs = http.match('/api/runs/proj-a/sweep-1');
    expect(reqs).toHaveLength(1);
    reqs[0].flush({ project: 'proj-a', name: 'sweep-1', startedMs: 100, tasks: [{ id: 't1', state: 'running' }] });
    expect(state.run()?.project).toBe('proj-a');

    // Simulating run-detail -> leaf-detail navigation: stop() then watch() same (project, name) MUST re-subscribe.
    state.stop();
    state.watch('proj-a', 'sweep-1');
    const rewatched = http.expectOne('/api/runs/proj-a/sweep-1');
    rewatched.flush({ project: 'proj-a', name: 'sweep-1', startedMs: 100, tasks: [{ id: 't1', state: 'ok' }] });
    expect(state.run()?.tasks[0].state).toBe('ok');

    // Switching to same run name in a different project clears stale data immediately and fetches proj-b.
    state.watch('proj-b', 'sweep-1');
    expect(state.run()).toBeNull();
    const projB = http.expectOne('/api/runs/proj-b/sweep-1');
    projB.flush({ project: 'proj-b', name: 'sweep-1', startedMs: 200, tasks: [] });
    expect(state.run()?.project).toBe('proj-b');
    state.stop();
  });

  it('follows the polling time the server gives after the run was opened', () => {
    vi.useFakeTimers();
    try {
      TestBed.configureTestingModule({
        providers: [provideHttpClient(), provideHttpClientTesting(), { provide: SseService, useValue: { connect: () => {}, events$, reconnected$ } }],
      });
      const state = TestBed.inject(RunDetailState);
      const http = TestBed.inject(HttpTestingController);
      state.watch('proj-a', 'sweep-1');
      TestBed.tick();
      http.expectOne('/api/runs/proj-a/sweep-1').flush({ project: 'proj-a', name: 'sweep-1', startedMs: 100, tasks: [{ id: 't1', state: 'running' }] });
      TestBed.inject(EstateState).uiPollMs.set(60_000);
      TestBed.tick();
      vi.advanceTimersByTime(59_000);
      http.expectNone('/api/runs/proj-a/sweep-1');
      vi.advanceTimersByTime(1000);
      http.expectOne('/api/runs/proj-a/sweep-1');
      state.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
