import { Component, input } from '@angular/core';

/** On a button that shows or hides something: points right while closed and down while open. */
@Component({
  selector: 'swarm-chevron',
  host: { 'aria-hidden': 'true' },
  template: `<svg viewBox="0 0 16 16"><path [attr.d]="open() ? 'M3 6l5 5 5-5' : 'M6 3l5 5-5 5'" /></svg>`,
  styles: `
    :host { display: block; flex: none; width: 16px; height: 16px; }
    svg { display: block; fill: none; stroke: var(--muted); stroke-width: 2; }
  `,
})
export class ChevronComponent {
  readonly open = input.required<boolean>();
}
