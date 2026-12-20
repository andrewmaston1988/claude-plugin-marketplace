import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PROVIDER_KEY, baseModel } from '../core/live/live-math';
import { ProviderLogoComponent } from './provider-logo.component';

@Component({
  selector: 'swarm-provider-chip',
  standalone: true,
  imports: [RouterLink, ProviderLogoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (link()) {
      <a class="pchip" [class]="providerClass()" [routerLink]="link()">
        <swarm-provider-logo [provider]="provider()" [chip]="true" />
        <span>{{ displayLabel() }}</span>
      </a>
    } @else {
      <span class="pchip" [class]="providerClass()">
        <swarm-provider-logo [provider]="provider()" [chip]="true" />
        <span>{{ displayLabel() }}</span>
      </span>
    }
  `,
})
export class ProviderChipComponent {
  readonly provider = input<string | null | undefined>(null);
  readonly model = input<string | null | undefined>(null);
  readonly link = input<string[] | null>(null);

  readonly providerClass = computed(() => PROVIDER_KEY(this.provider()));
  readonly displayLabel = computed(() => {
    const m = baseModel(this.model());
    return m || this.provider() || 'agentless';
  });
}
