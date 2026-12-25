import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/** Grey shapes where the content will be. `title` is a page's heading, `rows` a list, `sections` closed headings. */
@Component({
  selector: 'swarm-skeleton',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'status' },
  template: `
    <span class="vh">{{ label() }}</span>
    @if (title()) { <i class="title"></i><i class="line"></i> }
    @for (width of widths(); track $index) {
      <div [class]="shape()"><i [style.width.%]="width"></i>@if (shape() === 'rows') { <i class="bar"></i> }</div>
    }
  `,
  styles: `
    /* The wait hides it on a quick load, so it does not flash. */
    :host { display: block; animation: arrive 0.2s 0.15s ease-out backwards; }
    i { display: block; height: 14px; border-radius: 7px; background: var(--rule); animation: pulse 1.6s ease-in-out infinite; }
    .title { width: 62%; height: 24px; margin: 4px 0 14px; border-radius: 8px; }
    .line { width: 40%; margin-bottom: 22px; }
    .rows { display: grid; align-content: center; gap: 10px; height: 58px; }
    .rows .bar { width: 100%; height: 5px; }
    .sections { display: grid; align-content: center; height: 46px; margin-top: 10px; border-bottom: 2px solid var(--rule); }
    @keyframes arrive { from { opacity: 0; } }
    @keyframes pulse { 50% { opacity: 0.35; } }
    @media (prefers-reduced-motion: reduce) { :host, i { animation: none; } }
  `,
})
export class SkeletonComponent {
  readonly label = input.required<string>();
  readonly shape = input<'rows' | 'sections'>('rows');
  readonly count = input(4);
  readonly title = input(false);

  readonly widths = computed(() => Array.from({ length: this.count() }, (_, i) => [46, 34, 52, 40][i % 4]));
}
