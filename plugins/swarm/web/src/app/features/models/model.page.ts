import { Component, computed, inject, input } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { fmtMult, fmtScore, modelLabel } from '../../core/format';
import { humanLabel } from '../../core/names';
import { GRADES_HINT, groupModels, scoreScale, skillRows, trustOf } from '../../core/scores/scores';
import { BackLinkComponent } from '../../ui/back-link.component';
import { CoinStackComponent } from '../../ui/coin-stack.component';
import { DomainSelectComponent } from '../../ui/domain-select.component';
import { MeterComponent } from '../../ui/meter.component';
import { NoticeComponent } from '../../ui/notice.component';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { ScoreDotComponent } from '../../ui/score-dot.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { ValueChartComponent } from '../../ui/value-chart.component';
import { domainsOf, modelScores, orEmpty } from './model-scores';
import { ScoresWaitComponent } from './scores-wait.component';

/** One model: how good it is at each skill, what it costs for that, and how often it goes wrong. */
@Component({
  selector: 'swarm-model-page',
  imports: [RouterLink, BackLinkComponent, CoinStackComponent, DomainSelectComponent, MeterComponent, NoticeComponent, ProviderLogoComponent, ScoreDotComponent, ScoresWaitComponent, SegSwitcherComponent, ValueChartComponent],
  templateUrl: './model.page.html',
  styleUrl: './model.page.scss',
})
export class ModelPage {
  private readonly router = inject(Router);
  readonly gradesHint = GRADES_HINT;
  readonly fmtScore = fmtScore;
  readonly model = input.required<string>();
  readonly domain = input('', { transform: orEmpty });
  readonly provider = input<string>();
  readonly scores = modelScores(this.domain);

  readonly name = computed(() => modelLabel(this.model()));
  readonly query = computed(() => (this.domain() ? { domain: this.domain() } : null));
  readonly domains = computed(() => domainsOf(this.scores));

  private readonly groups = computed(() => groupModels(this.scores.perf()?.overall ?? []));
  readonly row = computed(() => Object.values(this.groups()).flat().find((row) => row.model === this.model()) ?? null);
  readonly newer = computed(() => {
    const model = this.row()?.supersededBy;
    return model ? { name: modelLabel(model), link: ['/perf/model', model] } : null;
  });

  /** This model in each provider's costs. A provider may name a cloud model without its suffix. */
  private readonly costs = computed(() =>
    (this.scores.perf()?.views?.cost?.sections ?? []).flatMap((section) => {
      const row = section.rows.find((r) => r.model === this.model()) ?? section.rows.find((r) => modelLabel(r.model) === this.name());
      return row ? [{ section, row }] : [];
    }),
  );
  readonly costIndex = computed(() => Math.max(0, this.costs().findIndex(({ section }) => section.provider === this.provider())));
  readonly cost = computed(() => {
    const found = this.costs().at(this.costIndex());
    if (!found) return null;
    const { section, row } = found;
    return { section, row, name: humanLabel(section.provider), text: fmtMult(row.multiplier), placed: row.multiplier != null && row.weighted != null };
  });
  readonly costProviders = computed<SegOption[]>(() =>
    this.costs().map(({ section: { provider } }) => ({ label: humanLabel(provider), value: provider, provider, link: [], queryParams: { ...this.query(), provider }, inPlace: true })),
  );
  readonly providers = computed(() => this.row()?.providers ?? this.costs().map(({ section }) => section.provider));

  readonly skills = computed(() => {
    const { ranked, few } = this.groups();
    const skills = skillRows(this.scores.perf()?.report ?? [], [...ranked, ...few, { model: this.model() }]);
    return skills.map(({ id, name, cells, top }) => {
      const cell = cells.get(this.model());
      const best = top.find((c) => c.model !== this.model() || !this.newer());
      return { id, name, link: ['/perf/aspect', id], score: cell?.weighted, n: cell?.n ?? 0, best: best?.weighted ?? null, isBest: best?.model === this.model() };
    });
  });
  readonly skillScale = computed(() => scoreScale(this.skills().flatMap((s) => [s.score, s.best])));

  readonly trust = computed(() => {
    const row = this.scores.perf()?.views?.reliability?.find((r) => r.model === this.model());
    if (!row) return null;
    const { share, parts, infra } = trustOf(row);
    return { total: row.total, parts, infra, percent: (share ?? 0) * 100, share };
  });
  readonly known = computed(() => !!this.row() || !!this.costs().length || !!this.trust());

  choose(domain: string): void {
    void this.router.navigate([], { queryParams: { domain: domain || null }, queryParamsHandling: 'merge' });
  }
}
