import { Component, computed, input } from '@angular/core';

/** Where a score sits between the ends of a scale. The number stands beside it, so a screen reader skips it. */
@Component({
  selector: 'swarm-score-dot',
  host: { 'aria-hidden': 'true' },
  template: `@if (at(); as left) { <i [style.left]="left"></i> }`,
  styles: `
    :host { display: block; position: relative; height: 12px; margin-inline: 6px; }
    :host::before { content: ''; position: absolute; inset: 5px -6px; border-radius: 1px; background: var(--track); }
    i { position: absolute; top: 0; width: 12px; height: 12px; margin-left: -6px; border-radius: 50%; background: var(--score); }
  `,
})
export class ScoreDotComponent {
  readonly score = input.required<number | null | undefined>();
  readonly scale = input.required<readonly [number, number]>();

  readonly at = computed(() => {
    const score = this.score();
    const [low, high] = this.scale();
    return score == null ? null : `${Math.max(0, Math.min(100, ((score - low) / (high - low)) * 100))}%`;
  });
}
