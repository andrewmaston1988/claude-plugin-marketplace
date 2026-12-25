import { Component, input } from '@angular/core';

/** How much is left, as a bar from zero. The number beside it says the same, so a screen reader skips it. */
@Component({
  selector: 'swarm-meter',
  host: { 'aria-hidden': 'true', '[class]': 'tone()' },
  template: `<i [style.width.%]="left()"></i>`,
  styles: `
    :host { display: block; height: 8px; border-radius: 4px; overflow: hidden; background: var(--track); }
    i { display: block; height: 100%; border-radius: 4px; background: var(--ok); }
    :host(.warn) i { background: var(--warn); }
    :host(.bad) i { background: var(--bad); }
  `,
})
export class MeterComponent {
  readonly left = input.required<number>();
  readonly tone = input<'ok' | 'warn' | 'bad'>('ok');
}
