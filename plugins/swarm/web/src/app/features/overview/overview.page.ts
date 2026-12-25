import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { RunSummary, TaskRow } from '../../core/api/models';
import { pollEvery } from '../../core/live/poll';
import {
  STATE_GLYPH,
  fmtMult,
  fmtScore,
  fmtTok,
  runRowKey,
  workTokens,
} from '../../core/live/live-math';
import { stateTone } from '../../core/live/agent-state';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { ProviderChipComponent } from '../../ui/provider-chip.component';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { RunRowComponent } from '../../ui/run-row.component';
import { SkeletonComponent } from '../../ui/skeleton.component';

const HUB_FINISHED = 5;
const FLYOUT_KEY = 'swarm.ovFlyout';

function readFlyoutPref(): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(FLYOUT_KEY) === '1';
  } catch {
    return false;
  }
}

@Component({
  selector: 'swarm-overview-page',
  standalone: true,
  imports: [SkeletonComponent, NgTemplateOutlet, RouterLink, RunRowComponent, ProviderLogoComponent, ProviderChipComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './overview.page.html',
})
export class OverviewPage implements OnInit, OnDestroy {
  readonly estate = inject(EstateState);
  readonly analytics = inject(AnalyticsState);
  readonly detail = inject(RunDetailState);
  private readonly router = inject(Router);
  private readonly subs = new Subscription();

  private readonly usagePoll$ = pollEvery(this.estate.usagePollMs);
  private readonly statsPoll$ = pollEvery(this.estate.statsPollMs);

  readonly flyoutOpen = signal<boolean>(readFlyoutPref());
  readonly expandedKey = signal<string | null>(null);
  readonly recentDone = computed(() => this.estate.recentFinished().slice(0, HUB_FINISHED));

  readonly usageRows = computed(() => {
    const usages = this.analytics.usage()?.usages ?? [];
    return usages.map((u) => {
      const lim = (u.limits ?? []).find((l) => l.kind !== 'weekly_scoped' && (l.kind === 'weekly_all' || l.kind === 'weekly' || l.kind === 'week'))
        ?? (u.limits ?? []).find((l) => l.kind !== 'weekly_scoped');
      const left = u.state === 'exhausted' && (!lim || lim.percent >= 100)
        ? 0
        : lim ? Math.max(0, Math.min(100, Math.round(100 - lim.percent))) : null;
      return { provider: u.provider, left };
    });
  });

  readonly bestValueRows = computed(() =>
    (this.analytics.cost()?.sections ?? [])
      .filter((s) => s.best)
      .map((s) => ({
        provider: s.provider,
        model: s.best!.model,
        score: fmtScore(s.best!.weighted),
        mult: fmtMult(s.best!.multiplier),
      })),
  );

  readonly panelHasData = computed(() =>
    this.usageRows().length > 0 || (this.estate.grading() && this.bestValueRows().length > 0),
  );

  ngOnInit(): void {
    this.analytics.loadUsage();
    this.analytics.loadCost();
    this.analytics.loadPerf();
    this.subs.add(this.usagePoll$.subscribe(() => this.analytics.loadUsage(true)));
    this.subs.add(
      this.statsPoll$.subscribe(() => {
        this.analytics.loadCost(true);
        this.analytics.loadPerf(undefined, undefined, true);
      }),
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
    if (this.expandedKey()) this.detail.stop();
  }

  rowKey(r: RunSummary): string {
    return runRowKey(r);
  }

  toggleFlyout(): void {
    const next = !this.flyoutOpen();
    this.flyoutOpen.set(next);
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(FLYOUT_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
    }
  }

  toggleInlineRun(r: RunSummary): void {
    const k = runRowKey(r);
    if (this.expandedKey() === k) {
      this.expandedKey.set(null);
      this.detail.stop();
    } else {
      this.expandedKey.set(k);
      this.detail.watch(r.project, r.name);
    }
  }

  openLeaf(r: RunSummary, t: TaskRow): void {
    void this.router.navigate(['/run', r.project, r.name, 'leaf', t.id]);
  }

  openModel(model: string): void {
    void this.router.navigate(['/perf/model', model]);
  }

  toneOf(state: string): string {
    return stateTone(state);
  }

  glyphOf(state: string): string {
    return STATE_GLYPH[state] ?? '?';
  }

  taskTokens(t: TaskRow): string | null {
    const n = workTokens(t.tokens);
    return n > 0 ? fmtTok(n) : null;
  }
}
