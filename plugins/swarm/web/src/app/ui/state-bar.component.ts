import { Component, input } from '@angular/core';
import { StateCount } from '../core/live/agent-state';

/** How a run's agents stand, as one bar. The words beside it say the same, so a screen reader skips it. */
@Component({
  selector: 'swarm-state-bar',
  host: { 'aria-hidden': 'true' },
  template: `@for (c of counts(); track c.word) { <i class="tone-{{ c.tone }}" [style.flex-grow]="c.n"></i> }`,
  styles: `
    :host { display: flex; gap: 2px; height: 8px; border-radius: 4px; overflow: hidden; background: var(--track); }
    i { flex: 0 1 0; min-width: 4px; }
    .tone-skip { background: var(--rail-line); }
    .tone-done { background: var(--ok); }
    .tone-run { background: var(--run); }
    .tone-hold { background: var(--warn); }
    .tone-bad { background: var(--bad); }
    .tone-wait { background: none; }
  `,
})
export class StateBarComponent {
  readonly counts = input.required<readonly StateCount[]>();
}
