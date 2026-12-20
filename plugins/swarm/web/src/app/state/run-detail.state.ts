import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { Subscription, catchError, exhaustMap, filter, interval, merge, of } from 'rxjs';
import { RunDetail } from '../core/api/models';
import { SwarmApiService } from '../core/api/swarm-api.service';
import { WaveGroup, groupTasksByWave } from '../core/live/graph-layout';
import { LIVE_STATES, abortCounts, runEnded } from '../core/live/live-math';
import { SseService } from '../core/live/sse.service';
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

  private activeSub: Subscription | null = null;
  private activeKey: string | null = null;

  readonly run = signal<RunDetail | null>(null);
  readonly loading = signal<boolean>(false);
  readonly error = signal<string | null>(null);
  readonly conflict = signal<RunConflict | null>(null);
  readonly closedWaves = signal<ReadonlySet<number>>(new Set());

  readonly waves = computed<WaveGroup[]>(() =>
    groupTasksByWave(this.run()?.tasks ?? []),
  );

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
      this.closedWaves.set(new Set());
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
            this.error.set(err instanceof Error ? err.message : 'failed to load run');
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
      interval(Math.max(1000, this.estate.uiPollMs())),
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

  toggleWave(depth: number): void {
    const next = new Set(this.closedWaves());
    if (next.has(depth)) next.delete(depth);
    else next.add(depth);
    this.closedWaves.set(next);
  }

  openWave(depth: number): void {
    if (!this.closedWaves().has(depth)) return;
    const next = new Set(this.closedWaves());
    next.delete(depth);
    this.closedWaves.set(next);
  }

  stop(): void {
    this.activeSub?.unsubscribe();
    this.activeSub = null;
  }

  ngOnDestroy(): void {
    this.stop();
  }
}
