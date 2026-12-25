import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { linkScroll } from '../core/layout/link-scroll';
import { ProviderLogoComponent } from './provider-logo.component';

export interface SegOption {
  label: string;
  value: string;
  link?: string[];
  queryParams?: Record<string, string> | null;
  /** The link changes part of this page: keep the scroll position, and let Back leave the page. */
  inPlace?: boolean;
  provider?: string | null;
}

@Component({
  selector: 'swarm-seg-switcher',
  standalone: true,
  imports: [RouterLink, ProviderLogoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './seg-switcher.component.html',
  styleUrl: './seg-switcher.component.scss',
})
export class SegSwitcherComponent {
  readonly linkScroll = linkScroll;
  readonly options = input.required<readonly SegOption[]>();
  readonly activeIndex = input<number>(0);
  readonly iconsOnly = input<boolean>(false);
  readonly choose = output<string>();
}
