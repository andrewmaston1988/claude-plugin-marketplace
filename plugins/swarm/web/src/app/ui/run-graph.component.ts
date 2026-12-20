import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { RunDetail, TaskRow } from '../core/api/models';
import { LayoutService } from '../core/layout/layout.service';
import { WaveGroup, computeRailLayout, groupTasksByWave } from '../core/live/graph-layout';
import {
  STATE_GLYPH,
  elapsedText,
  fmtTok,
  quietSecs,
  stateTone,
  waveOpen,
  workTokens,
} from '../core/live/live-math';
import { ProviderChipComponent } from './provider-chip.component';
import { StatusBarComponent } from './status-bar.component';

@Component({
  selector: 'swarm-run-graph',
  standalone: true,
  imports: [ProviderChipComponent, StatusBarComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-graph.component.html',
})
export class RunGraphComponent {
  readonly run = input.required<RunDetail>();
  readonly tasks = input<readonly TaskRow[] | null>(null);
  readonly closedWaves = input<ReadonlySet<number>>(new Set());
  readonly nowMs = input<number>(Date.now());
  readonly focusId = input<string | null>(null);
  readonly waveToggle = output<number>();
  readonly waveOpenRequest = output<number>();

  readonly layout = inject(LayoutService);
  private readonly router = inject(Router);
  private readonly el = inject(ElementRef<HTMLElement>);

  readonly activeTasks = computed(() => this.tasks() ?? this.run().tasks ?? []);
  readonly waves = computed<WaveGroup[]>(() => groupTasksByWave(this.activeTasks()));
  private readonly measured = signal<{ y: Map<string, number>; height: number } | null>(null);

  readonly rail = computed(() => {
    const m = this.measured();
    return computeRailLayout(this.waves(), this.closedWaves(), {
      rowHeight: this.layout.isDesktop() ? 44 : 60,
      waveHeaderHeight: 32,
      measuredY: m?.y,
      measuredHeight: m?.height,
    });
  });

  constructor() {
    afterRenderEffect(() => {
      // Re-measure whenever waves, collapsed set, or desktop breakpoint changes.
      this.waves();
      this.closedWaves();
      this.layout.isDesktop();
      const body = this.el.nativeElement.querySelector('.graph-body') as HTMLElement | null;
      if (!body) return;
      const bodyRect = body.getBoundingClientRect();
      if (bodyRect.height <= 0) return;
      const rows = body.querySelectorAll<HTMLElement>('[data-rail-key]');
      const nextY = new Map<string, number>();
      rows.forEach((row) => {
        const key = row.getAttribute('data-rail-key');
        if (!key) return;
        const r = row.getBoundingClientRect();
        nextY.set(key, Math.round(r.top - bodyRect.top + r.height / 2));
      });
      const h = Math.round(bodyRect.height);
      const prev = this.measured();
      const same =
        prev !== null &&
        prev.height === h &&
        prev.y.size === nextY.size &&
        [...nextY.entries()].every(([k, v]) => prev.y.get(k) === v);
      if (!same) this.measured.set({ y: nextY, height: h });
    });
    effect(() => {
      const id = this.focusId();
      if (!id) return;
      const targetWave = this.waves().find((w) => w.tasks.some((t) => t.id === id));
      if (targetWave && this.closedWaves().has(targetWave.depth)) {
        this.waveOpenRequest.emit(targetWave.depth);
      }
      setTimeout(() => {
        const node = this.el.nativeElement.querySelector(`[data-task-id="${CSS.escape(id)}"]`);
        if (node && typeof node.scrollIntoView === 'function') {
          node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 60);
    });
  }

  isWaveOpen(depth: number): boolean {
    return waveOpen(depth, this.closedWaves());
  }

  waveCounts(w: WaveGroup): Record<string, number> {
    const out: Record<string, number> = {};
    for (const t of w.tasks) out[t.state] = (out[t.state] ?? 0) + 1;
    return out;
  }

  waveTokens(w: WaveGroup): string | null {
    const sum = w.tasks.reduce((acc, t) => acc + workTokens(t.tokens), 0);
    return sum > 0 ? fmtTok(sum) : null;
  }

  toneOf(state: string): string {
    return stateTone(state);
  }

  glyphOf(state: string): string {
    return STATE_GLYPH[state] ?? '?';
  }

  dotColor(state: string): string {
    return this.edgeStroke(stateTone(state));
  }

  edgeStroke(tone: string): string {
    if (tone === 'ok') return 'var(--ok)';
    if (tone === 'run') return 'var(--accent)';
    if (tone === 'warn') return 'var(--warn)';
    if (tone === 'bad') return 'var(--bad)';
    return 'var(--rule)';
  }

  taskElapsed(t: TaskRow): string | null {
    return elapsedText(t, this.nowMs());
  }

  taskQuiet(t: TaskRow): number | null {
    const q = quietSecs(t, this.nowMs());
    const threshold = Math.round((this.run().quietWarnMs ?? 60_000) / 1000);
    return q != null && q >= threshold ? q : null;
  }

  isQuiet(t: TaskRow): boolean {
    return !!t.quiet || this.taskQuiet(t) != null;
  }

  covWarn(t: TaskRow): string | null {
    if (!t.coverage || t.coverage.mustRead <= 0) return null;
    if (t.coverage.present >= t.coverage.mustRead) return null;
    return `${t.coverage.present}/${t.coverage.mustRead}`;
  }

  taskTokens(t: TaskRow): string | null {
    const n = workTokens(t.tokens);
    return n > 0 ? fmtTok(n) : null;
  }

  openTask(t: TaskRow): void {
    const r = this.run();
    const segment = t.kind === 'manifest' ? 'node' : 'leaf';
    void this.router.navigate(['/run', r.project, r.name, segment, t.id]);
  }
}
