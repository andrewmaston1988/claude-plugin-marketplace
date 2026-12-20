import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

@Component({
  selector: 'swarm-domain-select',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './domain-select.component.html',
})
export class DomainSelectComponent {
  readonly domains = input<readonly string[]>([]);
  readonly value = input<string>('');
  readonly valueChange = output<string>();

  onChange(ev: Event): void {
    this.valueChange.emit((ev.target as HTMLSelectElement).value);
  }
}
