import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { Subscription, catchError, exhaustMap, filter, merge, of } from 'rxjs';
import { RunDetail } from '../core/api/models';
import { SwarmApiService } from '../core/api/swarm-api.service';
import { LIVE_STATES, abortCounts, runEnded } from '../core/live/live-math';
import { MIN_LIVE_POLL_MS, pollEvery } from '../core/live/poll';
import { SseService } from '../core/live/sse.service';
import { loadError } from '../core/load-error';
import { EstateState } from './estate.state';

export interface RunConflict {
  conflict?: string[];
  remedy?: string;
  dirs?: string[];
  message?: string;
}

export function normalizeRunDetail(detail: RunDetail): RunDetail {
  if (!detail.abortedMs && !detail.stoppedMs) return detail;
  const tasks = (detail.tasks ?? []).map((t) =>
    LIVE_STATES.has(t.state) ? { ...t, state: 'aborted' } : t,
  );
  const rawByState = detail.totals?.byState ?? detail.byState;
  const coerced = abortCounts(rawByState);
  return {
    ...detail,
    tasks,
    byState: coerced,
    totals: detail.totals ? { ...detail.totals, byState: coerced } : { byState: coerced },
  };
}

@Injectable({ providedIn: 'root' })
export class RunDetailState implements OnDestroy {
  private readonly api = inject(SwarmApiService);
  private readonly sse = inject(SseService);
  private readonly estate = inject(EstateState);

  private readonly poll$ = pollEvery(this.estate.uiPollMs, MIN_LIVE_POLL_MS);
  private activeSub: Subscription | null = null;
  private activeKey: string | null = null;

  readonly run = signal<RunDetail | null>(null);
  readonly loading = signal<boolean>(false);
  readonly error = signal<string | null>(null);
  readonly conflict = signal<RunConflict | null>(null);
  /** Branches opened or closed by hand; the rest follow the tree's own rules. */
  readonly folds = signal<ReadonlyMap<string, boolean>>(new Map());

  watch(project: string, name: string): void {
    const key = `${project}\0${name}`;
    if (this.activeKey === key && this.activeSub) {
      return;
    }
    const keyChanged = this.activeKey !== key;
    this.stop();
    this.activeKey = key;
    if (keyChanged) {
      this.run.set(null);
      this.folds.set(new Map());
    }
    this.loading.set(!this.run());
    this.error.set(null);
    this.conflict.set(null);

    const fetchOnce = () =>
      this.api.getRun(project, name).pipe(
        catchError((err: unknown) => {
          if (err instanceof HttpErrorResponse && err.status === 409) {
            this.conflict.set((err.error as RunConflict) ?? { message: 'Run exists in multiple roots' });
          } else {
            this.error.set(loadError(err));
          }
          this.loading.set(false);
          return of(null);
        }),
      );

    const sseTicks$ = this.sse.events$.pipe(
      filter((m) => m.event === 'run' || m.event === 'runs'),
    );
    const liveTicks$ = merge(
      sseTicks$,
      this.sse.reconnected$,
      this.poll$,
    ).pipe(filter(() => !runEnded(this.run())));

    this.activeSub = merge(of(null), liveTicks$)
      .pipe(exhaustMap(() => fetchOnce()))
      .subscribe((detail) => {
        if (!detail) return;
        this.run.set(normalizeRunDetail(detail));
        this.loading.set(false);
        this.error.set(null);
        this.conflict.set(null);
      });
  }

  fold(id: string, open: boolean): void {
    this.folds.update((folds) => new Map(folds).set(id, open));
  }

  stop(): void {
    this.activeSub?.unsubscribe();
    this.activeSub = null;
  }

  ngOnDestroy(): void {
    this.stop();
  }
}
