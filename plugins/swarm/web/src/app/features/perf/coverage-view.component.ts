import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { PerfCell } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { baseModel } from '../../core/live/live-math';

const CW = 34;
const TILE = 22;
const LBL = 15;
const GAP = 2;
const HEAD = 16;
const ROW = LBL + TILE;

@Component({
  selector: 'swarm-coverage-view',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (models().length === 0 || aspects().length === 0) {
      <div class="empty">no graded leaves yet — nothing to cover.</div>
    } @else if (layout.isDesktop()) {
      <div class="covtable">
        <div class="cvhead" [style.grid-template-columns]="desktopCols()">
          <span>model</span>
          @for (a of aspects(); track a) {
            <span class="tap" [attr.title]="a" (click)="selectAspect.emit(a)">{{ a.slice(0, 5) }}</span>
          }
        </div>
        @for (m of models(); track m) {
          <div class="cvrow" [style.grid-template-columns]="desktopCols()" (click)="selectModel.emit(m)">
            <span class="cvname">{{ m }}</span>
            @for (a of aspects(); track a) {
              <span
                class="cvcell"
                [class.none]="countOf(m, a) === 0"
                [class.prov]="isProvisional(m, a)"
                [style.--cv]="depthOf(m, a)"
                [attr.title]="m + ' · ' + a + ' · n=' + countOf(m, a)"
              >
                {{ countOf(m, a) }}
              </span>
            }
          </div>
        }
      </div>
    } @else {
      <div class="cov">
        <svg [attr.viewBox]="svgViewBox()" preserveAspectRatio="xMinYMin meet" class="covgrid">
          <defs>
            <pattern id="perf-hatch" width="6" height="6" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
              <rect width="6" height="6" fill="var(--accent-soft)" />
              <line x1="0" y1="0" x2="0" y2="6" stroke="var(--accent)" stroke-width="2" />
            </pattern>
          </defs>
          @for (a of aspects(); track a; let c = $index) {
            <text
              [attr.x]="c * CW + CW / 2"
              [attr.y]="HEAD - 5"
              text-anchor="middle"
              font-size="9"
              fill="var(--muted)"
              style="cursor: pointer"
              (click)="selectAspect.emit(a)"
            >
              <title>{{ a }}</title>
              {{ a.slice(0, 5) }}
            </text>
          }
          @for (m of models(); track m; let r = $index) {
            <text
              x="2"
              [attr.y]="HEAD + r * ROW + 11"
              font-size="10"
              fill="var(--muted)"
              style="cursor: pointer"
              (click)="selectModel.emit(m)"
            >
              {{ shortModel(m) }}
            </text>
            @for (a of aspects(); track a; let c = $index) {
              <rect
                [attr.x]="c * CW + GAP / 2"
                [attr.y]="HEAD + r * ROW + LBL + GAP / 2"
                [attr.width]="CW - GAP"
                [attr.height]="TILE - GAP"
                rx="3"
                [attr.fill]="tileFill(m, a)"
                [attr.stroke]="countOf(m, a) === 0 ? 'var(--rule)' : 'none'"
                stroke-width="1"
              >
                <title>{{ m }} · {{ a }} · n={{ countOf(m, a) }}{{ isProvisional(m, a) ? ' · provisional' : '' }}</title>
              </rect>
              @if (countOf(m, a) > 0) {
                <text
                  [attr.x]="c * CW + CW / 2"
                  [attr.y]="HEAD + r * ROW + LBL + TILE / 2 + 3.5"
                  text-anchor="middle"
                  font-size="10"
                  fill="#fff"
                >
                  {{ countOf(m, a) }}
                </text>
              }
            }
          }
        </svg>
      </div>
    }
  `,
})
export class CoverageViewComponent {
  readonly layout = inject(LayoutService);

  readonly aspects = input<readonly string[]>([]);
  readonly models = input<readonly string[]>([]);
  readonly cells = input<readonly PerfCell[]>([]);
  readonly selectModel = output<string>();
  readonly selectAspect = output<string>();

  readonly CW = CW;
  readonly TILE = TILE;
  readonly LBL = LBL;
  readonly GAP = GAP;
  readonly HEAD = HEAD;
  readonly ROW = ROW;

  private readonly lookup = computed(() => {
    const map = new Map<string, PerfCell>();
    for (const c of this.cells()) {
      map.set(`${c.model}\0${c.aspect ?? ''}`, c);
    }
    return map;
  });

  readonly desktopCols = computed(() => `180px repeat(${this.aspects().length}, minmax(0, 1fr))`);
  readonly svgViewBox = computed(
    () => `0 0 ${Math.max(1, this.aspects().length) * CW} ${HEAD + this.models().length * ROW}`,
  );

  shortModel(m: string): string {
    return baseModel(m);
  }

  countOf(m: string, a: string): number {
    return this.lookup().get(`${m}\0${a}`)?.n ?? 0;
  }

  isProvisional(m: string, a: string): boolean {
    const c = this.lookup().get(`${m}\0${a}`);
    return !!c && c.n > 0 && !!c.provisional;
  }

  depthOf(m: string, a: string): string {
    return (Math.min(this.countOf(m, a), 120) / 120).toFixed(2);
  }

  tileFill(m: string, a: string): string {
    const n = this.countOf(m, a);
    if (n === 0) return 'none';
    return this.isProvisional(m, a) ? 'url(#perf-hatch)' : 'var(--accent)';
  }
}
