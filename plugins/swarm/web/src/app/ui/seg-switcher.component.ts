import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ProviderLogoComponent } from './provider-logo.component';

export interface SegOption {
  label: string;
  value: string;
  link?: string[];
  provider?: string | null;
}

@Component({
  selector: 'swarm-seg-switcher',
  standalone: true,
  imports: [RouterLink, ProviderLogoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './seg-switcher.component.html',
})
export class SegSwitcherComponent {
  readonly options = input.required<readonly SegOption[]>();
  readonly activeIndex = input<number>(0);
  readonly iconsOnly = input<boolean>(false);
  readonly select = output<string>();
}
