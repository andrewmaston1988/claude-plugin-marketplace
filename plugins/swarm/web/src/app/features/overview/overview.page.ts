import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, computed, effect, inject, linkedSignal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { allowanceRows } from '../../core/allowance';
import { LayoutService } from '../../core/layout/layout.service';
import { claimText, fmtScore, modelLabel } from '../../core/format';
import { gradingOn } from '../../core/scores/scores';
import { runEndMs, runRowKey } from '../../core/live/live-math';
import { pollEvery } from '../../core/live/poll';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { CoinStackComponent } from '../../ui/coin-stack.component';
import { LiveRunComponent } from '../../ui/live-run.component';
import { MeterComponent } from '../../ui/meter.component';
import { NoRunsComponent } from '../../ui/no-runs.component';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { RunLineComponent } from '../../ui/run-line.component';
import { RunTreeComponent } from '../../ui/run-tree.component';
import { SkeletonComponent } from '../../ui/skeleton.component';

const ENDED_WIDE = 8;
const ENDED_PHONE = 4;

@Component({
  selector: 'swarm-overview-page',
  imports: [NgTemplateOutlet, RouterLink, CoinStackComponent, LiveRunComponent, MeterComponent, NoRunsComponent, ProviderLogoComponent, RunLineComponent, RunTreeComponent, SkeletonComponent],
  templateUrl: './overview.page.html',
  styleUrl: './overview.page.scss',
})
export class OverviewPage {
  readonly estate = inject(EstateState);
  readonly analytics = inject(AnalyticsState);
  readonly detail = inject(RunDetailState);
  readonly layout = inject(LayoutService);
  readonly rowKey = runRowKey;

  /** The live run whose agents show: the newest, or the one opened by hand while it lives. Closed by hand, it stays closed until nothing runs. */
  readonly openKey = linkedSignal<string[], string | null>({
    source: () => this.estate.liveRuns().map(runRowKey),
    computation: (live, before) => {
      const closed = before?.value === null && before.source.length > 0;
      if (closed) return null;
      return before?.value && live.includes(before.value) ? before.value : (live[0] ?? null);
    },
  });

  private readonly midnight = computed(() => new Date(this.estate.nowMs()).setHours(0, 0, 0, 0));
  readonly ended = computed(() => {
    const runs = [...this.estate.recentFinished()].sort((a, b) => (runEndMs(b) ?? 0) - (runEndMs(a) ?? 0));
    const today = runs.filter((r) => (runEndMs(r) ?? 0) >= this.midnight());
    return {
      heading: today.length ? 'Ended today' : 'Latest runs',
      runs: (today.length ? today : runs).slice(0, this.layout.isDesktop() ? ENDED_WIDE : ENDED_PHONE),
    };
  });

  /** Rounded, so the clock that ticks each second does not rebuild the rows. */
  private readonly minute = computed(() => Math.floor(this.estate.nowMs() / 60_000) * 60_000);
  readonly allowance = computed(() => allowanceRows(this.analytics.usage(), this.minute()));

  readonly bestValue = computed(() =>
    (gradingOn(this.estate.grading(), this.analytics.cost()) ? (this.analytics.cost()?.sections ?? []) : []).flatMap(({ provider, best }) =>
      best ? [{ provider, link: ['/perf/model', best.model], model: modelLabel(best.model), claim: claimText(best.claim), score: fmtScore(best.weighted), coins: best.coins }] : [],
    ),
  );

  constructor() {
    this.analytics.loadUsage();
    this.analytics.loadCost();
    pollEvery(this.estate.usagePollMs).pipe(takeUntilDestroyed()).subscribe(() => this.analytics.loadUsage(true));
    pollEvery(this.estate.statsPollMs).pipe(takeUntilDestroyed()).subscribe(() => this.analytics.loadCost(true));
    effect(() => {
      const key = this.openKey();
      untracked(() => {
        const run = this.estate.liveRuns().find((r) => runRowKey(r) === key);
        if (run) this.detail.watch(run.project, run.name);
        else this.detail.stop();
      });
    });
    inject(DestroyRef).onDestroy(() => this.detail.stop());
  }

  toggle(key: string): void {
    this.openKey.update((open) => (open === key ? null : key));
  }
}
