import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { BehaviorSubject, Subject, Subscription, catchError, distinctUntilChanged, exhaustMap, filter, interval, merge, of, switchMap } from 'rxjs';
import { RunSummary, RunsResponse } from '../core/api/models';
import { SwarmApiService } from '../core/api/swarm-api.service';
import { PollView, finishedSince, projectOrder, shouldPoll } from '../core/live/live-math';
import { SseService } from '../core/live/sse.service';

export interface ProjectGroup {
  key: string;
  label: string;
  live: RunSummary[];
  finished: RunSummary[];
  totalFinished: number;
}

@Injectable({ providedIn: 'root' })
export class EstateState implements OnDestroy {
  private readonly api = inject(SwarmApiService);
  private readonly sse = inject(SseService);

  private readonly refreshTrigger$ = new Subject<void>();
  private readonly clockMs$ = new BehaviorSubject<number>(1000);
  private readonly uiPollMs$ = new BehaviorSubject<number>(5000);
  private readonly subs = new Subscription();
  private seenActive = new Map<string, boolean>();
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private titleTimer: ReturnType<typeof setTimeout> | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  private savedTitle = '';

  readonly runs = signal<RunSummary[]>([]);
  readonly finishedTotals = signal<Record<string, number>>({});
  readonly grading = signal<boolean>(true);
  readonly loading = signal<boolean>(true);
  readonly error = signal<string | null>(null);
  readonly nowMs = signal<number>(Date.now());
  readonly lastListAt = signal<number>(0);
  readonly uiPollMs = signal<number>(5000);
  readonly usagePollMs = signal<number>(60_000);
  readonly statsPollMs = signal<number>(300_000);
  readonly toast = signal<string | null>(null);
  readonly headerFlash = signal<boolean>(false);
  readonly activeView = signal<PollView>({ name: 'runs', run: null });
  readonly expandedGroups = signal<ReadonlySet<string>>(new Set());
  readonly openProjects = signal<ReadonlySet<string>>(new Set());

  readonly liveRuns = computed(() =>
    this.runs()
      .filter((r) => r.active)
      .sort((a, b) => b.startedMs - a.startedMs),
  );

  readonly liveCount = computed(() => this.liveRuns().length);

  readonly totalRunCount = computed(() => {
    const fin = Object.values(this.finishedTotals()).reduce((a, b) => a + b, 0);
    return fin + this.liveCount();
  });

  readonly recentFinished = computed(() =>
    this.runs()
      .filter((r) => !r.active)
      .sort((a, b) => b.mtimeMs - a.mtimeMs),
  );

  readonly projectGroups = computed<ProjectGroup[]>(() => {
    const byProject = new Map<string, RunSummary[]>();
    for (const r of this.runs()) {
      const k = r.group ?? r.project;
      const list = byProject.get(k);
      if (list) list.push(r);
      else byProject.set(k, [r]);
    }
    const totals = this.finishedTotals();
    return projectOrder(byProject).map((key) => {
      const rows = byProject.get(key) ?? [];
      const live = rows.filter((r) => r.active).sort((a, b) => b.startedMs - a.startedMs);
      const finished = rows.filter((r) => !r.active).sort((a, b) => b.mtimeMs - a.mtimeMs);
      return {
        key,
        label: rows[0]?.groupLabel ?? rows[0]?.project ?? key,
        live,
        finished,
        totalFinished: totals[key] ?? finished.length,
      };
    });
  });

  start(): void {
    this.sse.connect();

    this.subs.add(
      this.clockMs$
        .pipe(distinctUntilChanged(), switchMap((ms) => interval(ms)))
        .subscribe(() => this.nowMs.set(Date.now())),
    );

    const sseRuns$ = this.sse.events$.pipe(
      filter((m) => m.event === 'runs' || m.event === 'run'),
    );
    const poll$ = this.uiPollMs$.pipe(
      distinctUntilChanged(),
      switchMap((ms) => interval(ms)),
      filter(() => shouldPoll(this.activeView(), null)),
    );

    this.subs.add(
      merge(this.refreshTrigger$, sseRuns$, this.sse.reconnected$, poll$)
        .pipe(
          exhaustMap(() =>
            this.api.getRuns(this.expandedGroups()).pipe(
              catchError((err: unknown) => {
                this.error.set(err instanceof Error ? err.message : 'failed to load runs');
                this.loading.set(false);
                return of(null);
              }),
            ),
          ),
        )
        .subscribe((resp) => {
          if (!resp) return;
          this.applyResponse(resp);
        }),
    );

    this.refresh();
  }

  refresh(): void {
    this.refreshTrigger$.next();
  }

  setActiveView(view: PollView): void {
    this.activeView.set(view);
  }

  toggleProject(groupKey: string): void {
    const next = new Set(this.openProjects());
    if (next.has(groupKey)) {
      next.delete(groupKey);
      if (this.expandedGroups().has(groupKey)) {
        const exp = new Set(this.expandedGroups());
        exp.delete(groupKey);
        this.expandedGroups.set(exp);
      }
    } else {
      next.add(groupKey);
    }
    this.openProjects.set(next);
  }

  expandGroup(groupKey: string): void {
    const next = new Set(this.expandedGroups());
    next.add(groupKey);
    this.expandedGroups.set(next);
    this.refresh();
  }

  dismissToast(): void {
    this.toast.set(null);
  }

  private applyResponse(resp: RunsResponse): void {
    const { finished, seen } = finishedSince(this.seenActive, resp.runs);
    this.seenActive = seen;
    this.runs.set(resp.runs ?? []);
    this.finishedTotals.set(resp.finishedTotals ?? {});
    this.grading.set(resp.grading !== false);
    this.lastListAt.set(Date.now());
    if (resp.clockMs && resp.clockMs >= 250) this.clockMs$.next(resp.clockMs);
    if (resp.uiPollMs && resp.uiPollMs >= 1000) {
      this.uiPollMs.set(resp.uiPollMs);
      this.uiPollMs$.next(resp.uiPollMs);
    }
    if (resp.usagePollMs && resp.usagePollMs >= 5000) this.usagePollMs.set(resp.usagePollMs);
    if (resp.statsPollMs && resp.statsPollMs >= 5000) this.statsPollMs.set(resp.statsPollMs);
    this.error.set(null);
    this.loading.set(false);
    if (finished.length > 0) {
      this.celebrate(finished);
    }
  }

  private celebrate(finished: string[]): void {
    this.showToast(`Run finished: ${finished.join(', ')}`);
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(40);
      }
    } catch {
      // ignore vibration errors
    }
    if (typeof document !== 'undefined') {
      if (!this.titleTimer) this.savedTitle = document.title;
      document.title = `✓ ${finished[0]}`;
      if (this.titleTimer) clearTimeout(this.titleTimer);
      this.titleTimer = setTimeout(() => {
        document.title = this.savedTitle || 'swarm';
        this.titleTimer = null;
      }, 4000);
    }
    const v = this.activeView().name;
    if (v === 'runs' || v === 'overview') {
      this.headerFlash.set(true);
      if (this.flashTimer) clearTimeout(this.flashTimer);
      this.flashTimer = setTimeout(() => {
        this.headerFlash.set(false);
        this.flashTimer = null;
      }, 800);
    }
  }

  private showToast(msg: string): void {
    this.toast.set(msg);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast.set(null);
      this.toastTimer = null;
    }, 5000);
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
    if (this.toastTimer) clearTimeout(this.toastTimer);
    if (this.titleTimer) clearTimeout(this.titleTimer);
    if (this.flashTimer) clearTimeout(this.flashTimer);
  }
}
