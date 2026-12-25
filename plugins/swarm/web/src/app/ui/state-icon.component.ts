import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { Tone } from '../core/live/agent-state';

/** The state beside a page title: a tick, a cross, a moving ring, or a plain dot. The words next to it say the same. */
@Component({
  selector: 'swarm-state-icon',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class]': "'tone-' + tone()" },
  template: `
    <svg viewBox="0 0 24 24" aria-hidden="true">
      @switch (tone()) {
        @case ('run') { <circle class="dot" cx="12" cy="12" r="5" /><circle class="ring" pathLength="56" cx="12" cy="12" r="10" /> }
        @case ('done') { <circle class="dot" cx="12" cy="12" r="11" /><path d="M7 12.5l3.5 3.5L17 9" /> }
        @case ('bad') { <circle class="dot" cx="12" cy="12" r="11" /><path d="M8 8l8 8M16 8l-8 8" /> }
        @default { <circle class="dot" cx="12" cy="12" r="6" /> }
      }
    </svg>
  `,
  styles: `
    :host { flex: none; display: block; width: 26px; height: 26px; --tone: var(--rail-line); }
    :host(.tone-run) { --tone: var(--accent); }
    :host(.tone-done) { --tone: var(--ok); }
    :host(.tone-hold) { --tone: var(--warn); }
    :host(.tone-bad) { --tone: var(--bad); }
    svg { display: block; width: 100%; height: 100%; overflow: visible; }
    .dot { fill: var(--tone); }
    path { fill: none; stroke: var(--surface); stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; }
  `,
})
export class StateIconComponent {
  readonly tone = input.required<Tone>();
}
