import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { PROVIDER_KEY } from '../core/live/live-math';

const COIN_JITTER: readonly [number, number][] = [
  [88, -1],
  [84, 1.4],
  [93, -1.7],
  [86, 1],
  [94, -1.2],
];

const stackTop = (n: number): number => 108 - 21 * (n - 1) - 26;

@Component({
  selector: 'swarm-coin-stack',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (coinCount() !== null) {
      <span
        class="cbadge coins"
        [class]="providerClass()"
        [attr.data-coins]="coinCount()"
        [style.height.px]="boxHeight()"
        [attr.title]="'cost ' + coinCount() + ' of 5'"
        [attr.aria-label]="'cost ' + coinCount() + ' of 5'"
      >
        <svg [attr.viewBox]="viewBox()" [attr.width]="svgWidth()" [attr.height]="svgHeight()">
          <ellipse cx="90" cy="140" rx="62" ry="9" fill="#6b4300" opacity=".22" filter="url(#coin-shadow)" />
          @for (item of items(); track $index) {
            <use href="#coin" [attr.transform]="item" />
          }
        </svg>
      </span>
    } @else {
      <span class="cbadge none">—</span>
    }
  `,
})
export class CoinStackComponent {
  readonly coins = input<number | null | undefined>(null);
  readonly provider = input<string | null | undefined>(null);
  readonly scale = input<number>(0.17);

  readonly coinCount = computed(() => {
    const c = this.coins();
    if (c == null || c < 1) return null;
    return Math.min(5, Math.round(c));
  });
  readonly providerClass = computed(() => (this.provider() ? PROVIDER_KEY(this.provider()) : ''));
  readonly boxHeight = computed(() => Math.round((152 - stackTop(5)) * this.scale()));
  readonly top = computed(() => stackTop(this.coinCount() ?? 1));
  readonly heightUnits = computed(() => 152 - this.top());
  readonly viewBox = computed(() => `26 ${this.top()} 128 ${this.heightUnits()}`);
  readonly svgWidth = computed(() => Math.round(128 * this.scale()));
  readonly svgHeight = computed(() => Math.round(this.heightUnits() * this.scale()));
  readonly items = computed(() =>
    COIN_JITTER.slice(0, this.coinCount() ?? 0).map(
      ([x, r], i) => `translate(${x} ${108 - 21 * i}) rotate(${r})`,
    ),
  );
}
