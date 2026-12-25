import { Component, input } from '@angular/core';

/** A part of a whole, as a bar from zero. The number beside it says the same, so a screen reader skips it. */
@Component({
  selector: 'swarm-meter',
  host: { 'aria-hidden': 'true', '[class]': 'tone()' },
  template: `<i [style.width.%]="percent()"></i>`,
  styles: `
    :host { display: block; height: 8px; border-radius: 4px; overflow: hidden; background: var(--track); }
    i { display: block; height: 100%; border-radius: 4px; background: var(--ok); }
    :host(.warn) i { background: var(--warn); }
    :host(.bad) i { background: var(--bad); }
  `,
})
export class MeterComponent {
  readonly percent = input.required<number>();
  readonly tone = input<'ok' | 'warn' | 'bad'>('ok');
}
