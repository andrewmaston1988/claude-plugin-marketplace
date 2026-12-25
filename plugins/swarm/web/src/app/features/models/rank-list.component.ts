import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LayoutService } from '../../core/layout/layout.service';
import { fmtScore, modelLabel } from '../../core/format';
import { FIRST_MODELS } from '../../core/scores/scores';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { ScoreDotComponent } from '../../ui/score-dot.component';

export interface RankRow {
  model: string;
  place?: number | null;
  providers?: readonly string[];
  combined?: number | null;
  n: number;
  wtds?: Partial<Record<string, number>>;
  supersededBy?: string | null;
  /** "Best value on Ollama" */
  tags?: string[];
}

/** Models with their scores: a table on a wide screen, two lines each on a phone. */
@Component({
  selector: 'swarm-rank-list',
  imports: [NgTemplateOutlet, RouterLink, ProviderLogoComponent, ScoreDotComponent],
  templateUrl: './rank-list.component.html',
  styleUrl: './rank-list.component.scss',
})
export class RankListComponent {
  readonly layout = inject(LayoutService);
  readonly fmtScore = fmtScore;
  readonly rows = input.required<readonly RankRow[]>();
  readonly scale = input.required<readonly [number, number]>();
  readonly domain = input('');
  /** Skills with a column of their own on a wide screen. */
  readonly skills = input<readonly { id: string; name: string }[]>([]);
  /** What the number of grades counts, which differs by page. */
  readonly gradesHint = input.required<string>();

  readonly all = signal(false);
  readonly query = computed(() => (this.domain() ? { domain: this.domain() } : null));
  readonly items = computed(() =>
    (this.all() ? this.rows() : this.rows().slice(0, FIRST_MODELS)).map((row) => ({
      ...row,
      label: modelLabel(row.model),
      link: ['/perf/model', row.model],
      score: fmtScore(row.combined),
      note: row.supersededBy ? `Replaced by ${modelLabel(row.supersededBy)}` : (row.tags ?? []).join(', '),
    })),
  );
}
