import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PROVIDER_KEY, baseModel } from '../core/live/live-math';
import { ProviderLogoComponent } from './provider-logo.component';

@Component({
  selector: 'swarm-provider-chip',
  standalone: true,
  imports: [RouterLink, ProviderLogoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './provider-chip.component.html',
})
export class ProviderChipComponent {
  readonly provider = input<string | null | undefined>(null);
  readonly model = input<string | null | undefined>(null);
  readonly link = input<string[] | null>(null);
  /** Its agent is working now, so the disc beats. */
  readonly busy = input(false);
  readonly iconOnly = input(false);

  readonly providerClass = computed(() => PROVIDER_KEY(this.provider()));
  readonly displayLabel = computed(() => {
    const m = baseModel(this.model());
    return m || this.provider() || 'agentless';
  });
}
