import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

interface MetalPalette {
  metal: readonly string[];
  face: readonly string[];
  line: string;
  rim: string;
  top: string;
  visorLine: string;
  visor: string;
  glass: string;
  eye: string;
  medLine: string;
  screen: string;
  screenLit: string;
  pupil: string;
  shine: string;
  numeral: string;
}

const TROPHY_METALS: Record<'gold' | 'silver' | 'bronze', MetalPalette> = {
  gold: {
    metal: ['#8a4300', '#ffd12a', '#fff170', '#d68100', '#ffe04a', '#7a3500'],
    face: ['#fff8b0', '#ffd52a', '#b65f00'],
    line: '#713500', rim: '#ffcf27', top: '#ffe45a', visorLine: '#854100',
    visor: '#ffdd4d', glass: '#fff29a', eye: '#683000', medLine: '#c97600',
    screen: '#8b4300', screenLit: '#ffd94a', pupil: '#653000', shine: '#ffe66a', numeral: '#542600',
  },
  silver: {
    metal: ['#555d63', '#d9e0e5', '#ffffff', '#8e989f', '#e8edf0', '#4a5055'],
    face: ['#ffffff', '#dfe5e9', '#737d84'],
    line: '#4e565b', rim: '#cbd2d8', top: '#eef3f6', visorLine: '#626b71',
    visor: '#dce3e7', glass: '#f8fbfc', eye: '#444b50', medLine: '#7d878e',
    screen: '#5b646a', screenLit: '#e7ecef', pupil: '#41484d', shine: '#ffffff', numeral: '#4f585e',
  },
  bronze: {
    metal: ['#5f2d16', '#d98a4a', '#f4bd82', '#8e421f', '#d98243', '#4b2111'],
    face: ['#ffd2a0', '#c9793e', '#713218'],
    line: '#572813', rim: '#a85d28', top: '#e2a05f', visorLine: '#6d3219',
    visor: '#c77a42', glass: '#efbd8c', eye: '#4c2212', medLine: '#8f4825',
    screen: '#6c3219', screenLit: '#d28a50', pupil: '#4e2413', shine: '#f3c08a', numeral: '#542600',
  },
};

const MEDAL_NAMES = ['gold', 'silver', 'bronze'] as const;
const MEDAL_LABELS = ['first', 'second', 'third'] as const;

@Component({
  selector: 'swarm-trophy-badge',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (metal(); as m) {
      <span class="rk trophy" [attr.aria-label]="label()">
        <svg viewBox="48 6 204 418">
          <use [attr.href]="'#trophy-' + m" />
          <text x="150" y="377" text-anchor="middle" font-family="Georgia,serif" font-size="27" font-weight="bold" [attr.fill]="numeralColor()">
            {{ numeral() }}
          </text>
        </svg>
      </span>
    } @else {
      <span class="rk">{{ position() }}</span>
    }
  `,
})
export class TrophyBadgeComponent {
  readonly position = input<number | string>(0);
  readonly place = input<number>(0);

  readonly metal = computed(() => {
    const p = this.place();
    return p >= 1 && p <= 3 ? MEDAL_NAMES[p - 1] : null;
  });
  readonly label = computed(() => MEDAL_LABELS[this.place() - 1] ?? String(this.position()));
  readonly numeral = computed(() => 'I'.repeat(Math.max(1, Math.min(3, this.place()))));
  readonly numeralColor = computed(() => {
    const m = this.metal();
    return m ? TROPHY_METALS[m].numeral : '#542600';
  });
}

export { TROPHY_METALS };
