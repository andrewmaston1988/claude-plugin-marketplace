import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SseMessage, SseService } from '../core/live/sse.service';
import { EstateState } from './estate.state';

describe('EstateState', () => {
  const events$ = new Subject<SseMessage>();
  const reconnected$ = new Subject<void>();

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('single-flights overlapping SSE runs events via exhaustMap and clears expandedGroups on project collapse', () => {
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

    const estate = TestBed.inject(EstateState);
    const http = TestBed.inject(HttpTestingController);
    estate.start();

    // Initial request in flight: firing two overlapping SSE events must not start parallel requests.
    events$.next({ event: 'runs', data: '{}' });
    events$.next({ event: 'run', data: '{}' });
    const reqs = http.match('/api/runs');
    expect(reqs).toHaveLength(1);

    reqs[0].flush({
      runs: [{ project: 'demo', name: 'r1', active: false, startedMs: 100, mtimeMs: 200, byState: { ok: 1 } }],
      finishedTotals: { demo: 5 },
      clockMs: 1000,
      uiPollMs: 5000,
      usagePollMs: 60000,
      statsPollMs: 60000,
      grading: true,
    });

    expect(estate.totalRunCount()).toBe(5);
    estate.toggleProject('demo');
    estate.expandGroup('demo');
    const expReq = http.expectOne('/api/runs?expand=demo');
    expReq.flush({
      runs: [],
      finishedTotals: { demo: 5 },
      clockMs: 1000,
      uiPollMs: 5000,
      usagePollMs: 60000,
      statsPollMs: 60000,
      grading: true,
    });
    expect(estate.expandedGroups().has('demo')).toBe(true);

    // Collapsing the project clears its expanded state.
    estate.toggleProject('demo');
    expect(estate.openProjects().has('demo')).toBe(false);
    expect(estate.expandedGroups().has('demo')).toBe(false);
    estate.ngOnDestroy();
  });

  it("says a finished run's name in words, and leaves the title of a page opened during the message", () => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SseService, useValue: { connect: () => {}, events$: events$.asObservable(), reconnected$: reconnected$.asObservable() } },
      ],
    });
    try {
      document.title = 'Runs';
      const estate = TestBed.inject(EstateState);
      const http = TestBed.inject(HttpTestingController);
      estate.start();
      const answer = (active: boolean) => http.match('/api/runs').forEach((r) => r.flush({ runs: [{ project: 'p', name: 'swarm-audit-remainder-build-1', active, byState: {} }] }));
      const finish = () => {
        answer(true);
        events$.next({ event: 'runs', data: '{}' });
        answer(false);
      };
      finish();
      expect(estate.toast()).toBe('Run finished: Swarm audit remainder build');
      expect(document.title).toBe('Finished: Swarm audit remainder build');
      vi.advanceTimersByTime(4000);
      expect(document.title).toBe('Runs');
      events$.next({ event: 'runs', data: '{}' });
      finish();
      document.title = 'Cost';
      vi.advanceTimersByTime(4000);
      expect(document.title).toBe('Cost');
    } finally {
      vi.useRealTimers();
    }
  });
});
