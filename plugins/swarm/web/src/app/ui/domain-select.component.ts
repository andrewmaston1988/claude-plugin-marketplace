import { Component, input, output } from '@angular/core';
import { humanLabel } from '../core/names';

@Component({
  selector: 'swarm-domain-select',
  template: `
    @if (domains().length) {
      <label>
        <span>Kind of work</span>
        <select #pick (change)="valueChange.emit(pick.value)">
          <option value="" [selected]="!value()">All kinds</option>
          @for (domain of domains(); track domain) { <option [value]="domain" [selected]="domain === value()">{{ name(domain) }}</option> }
        </select>
      </label>
    }
  `,
  styles: `
    label { display: flex; align-items: center; gap: 10px; font-size: 14px; color: var(--muted); }
    select {
      flex: 1; min-width: 0; height: 44px; padding: 0 30px 0 12px; border: 1px solid var(--rule); border-radius: 10px;
      background: var(--surface-2) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%239aa0b1' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") no-repeat right 12px center;
      font: inherit; font-size: 16px; color: var(--ink); appearance: none;
    }
  `,
})
export class DomainSelectComponent {
  readonly name = humanLabel;
  readonly domains = input<readonly string[]>([]);
  readonly value = input<string>('');
  readonly valueChange = output<string>();
}
