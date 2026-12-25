import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { modelLabel } from '../../core/format';
import { FEW_JOBS, FIRST_MODELS, trustOf } from '../../core/scores/scores';
import { MeterComponent } from '../../ui/meter.component';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { modelScores, orEmpty } from './model-scores';
import { ModelsHeadComponent } from './models-head.component';
import { NoGradesComponent } from './no-grades.component';

const percent = (share: number): string => (share > 0 && share < 0.01 ? 'under 1%' : `${Math.round(share * 100)}%`);

@Component({
  selector: 'swarm-trust-page',
  imports: [NgTemplateOutlet, RouterLink, MeterComponent, ModelsHeadComponent, NoGradesComponent, ProviderLogoComponent],
  templateUrl: './trust.page.html',
  styleUrl: './trust.page.scss',
})
export class TrustPage {
  readonly domain = input('', { transform: orEmpty });
  readonly scores = modelScores(this.domain);
  readonly all = signal(false);
  readonly query = computed(() => (this.domain() ? { domain: this.domain() } : null));
  readonly few = FEW_JOBS;

  private readonly rows = computed(() =>
    (this.scores.perf()?.views?.reliability ?? [])
      .map((row) => {
        const { share, parts, infra } = trustOf(row);
        const text = share === null ? '' : percent(share);
        return { model: row.model, label: modelLabel(row.model), link: ['/perf/model', row.model], providers: row.providers, total: row.total, share, text, parts, infra };
      })
      .sort((a, b) => (b.share ?? -1) - (a.share ?? -1) || b.total - a.total),
  );
  readonly enough = computed(() => this.rows().filter((row) => row.total >= FEW_JOBS));
  readonly fewJobs = computed(() => this.rows().filter((row) => row.total < FEW_JOBS));
  readonly shown = computed(() => (this.all() ? this.enough() : this.enough().slice(0, FIRST_MODELS)));
  /** The bars run from nothing to the next ten per cent above the worst model. */
  readonly end = computed(() => Math.max(10, Math.ceil((this.enough()[0]?.share ?? 0) * 10) * 10));
}
