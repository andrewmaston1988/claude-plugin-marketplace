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
  templateUrl: './coin-stack.component.html',
  styles: `
    .cbadge { font-size: 11px; flex: none; }
    .cbadge.none { color: var(--faint); }
    .cbadge.coins { display: inline-flex; align-items: flex-end; }
    .coins.claude svg { filter: hue-rotate(-24deg) saturate(0.9); }
    .coins.codex svg { filter: hue-rotate(125deg) saturate(0.8); }
    .coins.antigravity svg { filter: hue-rotate(195deg) saturate(0.9); }
    .coins.ollama svg { filter: grayscale(1) brightness(1.2); }
    .coins.cursor { --coin-edge: #1b1a18; --coin-top: #1b1a18; --coin-face: #222120; --coin-robot: #1b1a18; --coin-screen: #222120; --coin-eye: #eeeeee; --coin-line: #999999; }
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
