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
  template: `
    <div class="seg">
      <div class="seg-rail" [class.seg-icons]="iconsOnly()" [style.--n]="options().length" [style.--i]="activeIndex()">
        <div class="seg-ind" aria-hidden="true"></div>
        @for (opt of options(); track opt.value; let i = $index) {
          @if (opt.link) {
            <a class="seg-label" [class.on]="i === activeIndex()" [routerLink]="opt.link" [attr.title]="opt.label" [attr.aria-label]="iconsOnly() ? opt.label : null">
              @if (opt.provider) { <swarm-provider-logo [provider]="opt.provider" [attr.role]="iconsOnly() ? 'img' : null" [attr.aria-label]="iconsOnly() ? opt.label : null" /> }
              <span class="seg-text">{{ opt.label }}</span>
            </a>
          } @else {
            <button type="button" class="seg-label" [class.on]="i === activeIndex()" [attr.title]="opt.label" [attr.aria-label]="iconsOnly() ? opt.label : null" (click)="select.emit(opt.value)">
              @if (opt.provider) { <swarm-provider-logo [provider]="opt.provider" [attr.role]="iconsOnly() ? 'img' : null" [attr.aria-label]="iconsOnly() ? opt.label : null" /> }
              <span class="seg-text">{{ opt.label }}</span>
            </button>
          }
        }
      </div>
    </div>
  `,
})
export class SegSwitcherComponent {
  readonly options = input.required<readonly SegOption[]>();
  readonly activeIndex = input<number>(0);
  readonly iconsOnly = input<boolean>(false);
  readonly select = output<string>();
}
