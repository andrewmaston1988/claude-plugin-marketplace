import { Component, computed, input, linkedSignal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CostBest, CostSectionRow } from '../core/api/models';
import { fmtMult, fmtScore } from '../core/format';
import { COST_GRADES_HINT, FEW_COST_GRADES } from '../core/scores/scores';
import { placePoints } from '../core/scores/value-chart';

/** The narrowest each size is drawn, in pixels, and its height. */
const COMPACT = { width: 295, height: 240 };
const WIDE = { width: 640, height: 340 };

/** One provider's models by cost and score. Text is HTML over an SVG line, so it keeps its size. */
@Component({
  selector: 'swarm-value-chart',
  imports: [RouterLink],
  templateUrl: './value-chart.component.html',
  styleUrl: './value-chart.component.scss',
})
export class ValueChartComponent {
  readonly fmtScore = fmtScore;
  readonly fmtMult = fmtMult;
  readonly few = FEW_COST_GRADES;
  readonly fewHint = COST_GRADES_HINT;
  readonly rows = input.required<readonly CostSectionRow[]>();
  readonly best = input<CostBest | null>(null);
  /** The model the page is about. */
  readonly picked = input<string | null>(null);
  readonly compact = input(false);

  readonly size = computed(() => (this.compact() ? COMPACT : WIDE));
  readonly chart = computed(() => placePoints(this.rows(), { ...this.size(), picked: this.picked(), best: this.best() }));
  /** The model named under the chart. */
  readonly chosen = linkedSignal(() => this.picked() ?? this.best()?.model ?? null);
  readonly named = computed(() => {
    const { points } = this.chart();
    const point = points.find((p) => p.model === this.chosen()) ?? points[0];
    return point ? { ...point, link: ['/perf/model', point.model] } : null;
  });
  readonly thin = computed(() => this.chart().points.some((p) => p.provisional));
}
