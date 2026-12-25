import { Component, input, output } from '@angular/core';
import { humanLabel } from '../core/names';

@Component({
  selector: 'swarm-domain-select',
  template: `
    @if (domains().length) {
      <label>
        <span>Kind of work</span>
        <select class="sel" #pick (change)="valueChange.emit(pick.value)">
          <option value="" [selected]="!value()">All kinds</option>
          @for (domain of domains(); track domain) { <option [value]="domain" [selected]="domain === value()">{{ name(domain) }}</option> }
        </select>
      </label>
    }
  `,
  styles: `
    label { display: flex; align-items: center; gap: 10px; font-size: 14px; color: var(--muted); }
    select { height: 44px; font-size: 16px; }
  `,
})
export class DomainSelectComponent {
  readonly name = humanLabel;
  readonly domains = input<readonly string[]>([]);
  readonly value = input<string>('');
  readonly valueChange = output<string>();
}
