import { Component, computed, inject, input } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { CostSection, CostSectionRow } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { claimText, fmtMult, fmtScore, modelLabel } from '../../core/format';
import { pollEvery } from '../../core/live/poll';
import { humanLabel } from '../../core/names';
import { COST_GRADES_HINT, FEW_COST_GRADES, gradingOn } from '../../core/scores/scores';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { CoinStackComponent } from '../../ui/coin-stack.component';
import { NoticeComponent } from '../../ui/notice.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { SkeletonComponent } from '../../ui/skeleton.component';
import { ValueChartComponent } from '../../ui/value-chart.component';

/** What a cost means beside its score. */
function verdictOf(row: CostSectionRow, section: CostSection): string {
  const beatenBy = row.dominatedBy?.slice(row.dominatedBy.indexOf('/') + 1);
  const said = row.weighted == null ? 'not graded' : row.onFrontier || row.model === section.best?.model ? 'best at its price' : beatenBy ? `beaten by ${modelLabel(beatenBy)}` : '';
  return [said, row.provisional ? `fewer than ${FEW_COST_GRADES} grades` : ''].filter(Boolean).join(', ');
}

@Component({
  selector: 'swarm-cost-page',
  imports: [RouterLink, CoinStackComponent, NoticeComponent, SegSwitcherComponent, SkeletonComponent, ValueChartComponent],
  templateUrl: './cost.page.html',
  styleUrl: './cost.page.scss',
})
export class CostPage {
  readonly analytics = inject(AnalyticsState);
  readonly layout = inject(LayoutService);
  private readonly estate = inject(EstateState);
  readonly provider = input<string>();
  readonly fewHint = COST_GRADES_HINT;

  readonly graded = computed(() => gradingOn(this.estate.grading(), this.analytics.cost()));
  private readonly sections = computed(() => this.analytics.cost()?.sections ?? []);
  readonly index = computed(() => Math.max(0, this.sections().findIndex((s) => s.provider === this.provider())));
  readonly providers = computed<SegOption[]>(() =>
    this.sections().map(({ provider }) => ({ label: humanLabel(provider), value: provider, provider, link: ['/cost', provider], inPlace: true })),
  );
  /** One provider at a time: a multiple of one provider's price says nothing about another's. */
  readonly section = computed(() => {
    const section = this.sections().at(this.index());
    if (!section) return null;
    const { best } = section;
    return {
      ...section,
      name: humanLabel(section.provider),
      best: this.graded() && best ? { ...best, name: modelLabel(best.model), link: ['/perf/model', best.model], why: claimText(best.claim) } : null,
      priced: section.rows
        .filter((row) => !row.unmeasured)
        .map((row) => ({ ...row, name: modelLabel(row.model), link: ['/perf/model', row.model], cost: fmtMult(row.multiplier), score: fmtScore(row.weighted), verdict: this.graded() ? verdictOf(row, section) : '' })),
      unpriced: section.rows.filter((row) => row.unmeasured).map((row) => ({ model: row.model, name: modelLabel(row.model), link: ['/perf/model', row.model] })),
    };
  });

  constructor() {
    this.analytics.loadCost();
    pollEvery(this.estate.statsPollMs).pipe(takeUntilDestroyed()).subscribe(() => this.analytics.loadCost(true));
  }
}
