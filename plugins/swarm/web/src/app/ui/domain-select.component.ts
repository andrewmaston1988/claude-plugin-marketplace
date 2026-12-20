import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

@Component({
  selector: 'swarm-domain-select',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (domains().length > 0) {
      <select class="sel" [value]="value()" (change)="onChange($event)">
        <option value="">all domains</option>
        @for (d of domains(); track d) {
          <option [value]="d">{{ d }}</option>
        }
      </select>
    }
  `,
})
export class DomainSelectComponent {
  readonly domains = input<readonly string[]>([]);
  readonly value = input<string>('');
  readonly valueChange = output<string>();

  onChange(ev: Event): void {
    this.valueChange.emit((ev.target as HTMLSelectElement).value);
  }
}
