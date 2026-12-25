import { Component, computed, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Allowance, allowanceRows } from '../../core/allowance';
import { pollEvery } from '../../core/live/poll';
import { humanLabel } from '../../core/names';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { MeterComponent } from '../../ui/meter.component';
import { NoticeComponent } from '../../ui/notice.component';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { SkeletonComponent } from '../../ui/skeleton.component';

interface Limit {
  name: string;
  /** Null where the provider has no such limit. */
  left: Allowance | null;
  none: string;
}

@Component({
  selector: 'swarm-usage-page',
  imports: [MeterComponent, NoticeComponent, ProviderLogoComponent, SkeletonComponent],
  templateUrl: './usage.page.html',
  styleUrl: './usage.page.scss',
})
export class UsagePage {
  readonly analytics = inject(AnalyticsState);
  private readonly estate = inject(EstateState);

  readonly rows = computed(() => {
    const refreshing = this.analytics.refreshingProviders();
    return allowanceRows(this.analytics.usage(), this.estate.nowMs()).map((row) => ({
      ...row,
      name: humanLabel(row.provider),
      reading: refreshing.has(row.provider),
      limits: [
        { name: 'This week', left: row.week, none: 'No weekly limit' },
        { name: 'This session', left: row.session, none: 'No session limit' },
      ] satisfies Limit[],
    }));
  });

  constructor() {
    this.analytics.loadUsage();
    pollEvery(this.estate.usagePollMs).pipe(takeUntilDestroyed()).subscribe(() => this.analytics.loadUsage(true));
  }
}
