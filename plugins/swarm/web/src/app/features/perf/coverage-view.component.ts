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
  templateUrl: './coverage-view.component.html',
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
