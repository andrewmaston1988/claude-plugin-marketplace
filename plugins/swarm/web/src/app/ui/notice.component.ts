import { Component, input, output } from '@angular/core';

/** A screen or panel with nothing to show: what happened and what to do. Anything between its tags goes under the text. */
@Component({
  selector: 'swarm-notice',
  template: `
    <section class="panel">
      @if (page()) { <h1 class="page-title">{{ heading() }}</h1> } @else { <h2>{{ heading() }}</h2> }
      <p>{{ text() }}</p>
      <ng-content />
      @if (action(); as label) { <button type="button" class="btn-line" (click)="act.emit()">{{ label }}</button> }
    </section>
  `,
  styles: `
    h1, h2 { margin: 0 0 6px; }
    h1 { padding: 0; }
    h2 { font-size: 18px; line-height: 1.3; }
    p { margin: 0; max-width: 65ch; color: var(--muted); }
    button { margin-top: 14px; }
  `,
})
export class NoticeComponent {
  readonly heading = input.required<string>();
  readonly text = input.required<string>();
  readonly action = input<string>();
  /** True where the notice is the whole screen, so the screen still has its one main heading. */
  readonly page = input(false);
  readonly act = output<void>();
}
