import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TaskRow } from '../core/api/models';
import { StateFilter, Tone, agentState, countText } from '../core/live/agent-state';
import { fmtTok, shortDur, workTokens } from '../core/live/live-math';
import { ProviderChipComponent } from './provider-chip.component';
import { humanLabel } from '../core/names';
import { RAIL_X, FILL, TreeRow, buildRunTree, dotY, spokesman } from '../core/run-tree/run-tree';

interface Bar {
  id: string;
  left: number;
  width: number;
  top: number;
  tone: Tone;
}

interface Dot {
  key: string;
  x: number;
  y: number;
  r: number;
  tone: Tone;
  upstream: boolean;
}

interface Chip {
  key: string;
  provider: string;
  model: string;
  busy: boolean;
  iconOnly: boolean;
}

interface RowView extends TreeRow {
  lead: string;
  tone: Tone;
  word: string;
  time: string;
  counts: string;
  chips: Chip[];
  tokens: string;
  /** What a working agent is doing, or why a failed one failed. A group is not an agent, so it has none. */
  now: string;
  bars: Bar[];
  strip: number;
  picked: boolean;
  upstream: boolean;
}

const TICK_STEPS = [30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 14_400, 28_800, 86_400].map((s) => s * 1000);

const tickText = (ms: number): string => (ms === 0 ? 'Start' : shortDur(ms));

@Component({
  selector: 'swarm-run-tree',
  standalone: true,
  imports: [NgTemplateOutlet, RouterLink, ProviderChipComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-tree.component.html',
  styleUrl: './run-tree.component.scss',
  host: { '[class.compact]': 'compact()' },
})
export class RunTreeComponent {
  readonly label = humanLabel;
  readonly tasks = input.required<readonly TaskRow[]>();
  readonly runLink = input.required<string[]>();
  readonly startMs = input.required<number>();
  /** Null while the run is live. */
  readonly endMs = input.required<number | null>();
  readonly nowMs = input.required<number>();
  readonly quietWarnMs = input(60_000);
  readonly compact = input(false);
  readonly picked = input<string | null>(null);
  readonly shown = input<string | null>(null);
  readonly folds = input<ReadonlyMap<string, boolean>>(new Map());
  readonly filter = input<StateFilter>('all');
  readonly find = input('');
  readonly foldChange = output<{ id: string; open: boolean }>();

  readonly tree = computed(() =>
    buildRunTree(this.tasks(), {
      folds: this.folds(),
      compact: this.compact(),
      filter: this.filter(),
      find: this.find(),
      picked: this.picked(),
    }),
  );

  private readonly clockEnd = computed(() => {
    const ends = this.tasks().map((t) => (t.startedMs && t.durationMs ? t.startedMs + t.durationMs : 0));
    return Math.max(this.endMs() ?? this.nowMs(), this.startMs() + 1000, ...ends);
  });

  /** Time since the run started, ending on how long the whole run took. */
  readonly ticks = computed(() => {
    const span = this.clockEnd() - this.startMs();
    const step = TICK_STEPS.find((s) => span / s <= (this.compact() ? 4 : 6)) ?? span;
    const out: { at: number; text: string }[] = [];
    for (let ms = 0; ms <= span; ms += step) {
      const at = (ms / span) * 100;
      if (at <= (this.compact() ? 80 : 92)) out.push({ at, text: tickText(ms) });
    }
    return [...out, { at: 100, text: shortDur(span) }];
  });

  readonly rows = computed<RowView[]>(() => {
    const shown = this.tasks().find((t) => t.id === this.shown());
    const upstream = new Set(shown?.after ?? shown?.dependsOn ?? []);
    return this.tree().rows.map((row) => this.view(row, upstream));
  });

  readonly dots = computed<Dot[]>(() =>
    this.rows()
      .filter((r) => r.kind !== 'more' && r.tasks.length > 0)
      .map((r) => ({ key: r.key, x: RAIL_X[r.level], y: dotY(r), r: r.level ? 4.5 : 5.5, tone: r.tone, upstream: r.upstream })),
  );

  private view(row: TreeRow, upstream: ReadonlySet<string>): RowView {
    const lead = spokesman(row.tasks);
    const state = lead ? agentState(lead, this.nowMs(), this.quietWarnMs()) : null;
    const folded = row.kind !== 'agent';
    const spent = row.tasks.reduce((sum, t) => sum + workTokens(t.tokens), 0);
    return {
      ...row,
      lead: lead?.id ?? '',
      tone: state?.tone ?? 'kept',
      word: state?.word ?? '',
      time: state && lead ? this.timeOf(row.tasks, lead, state.tone, state.quietFor) : '',
      counts: folded ? countText(row.tasks, 2) : '',
      chips: folded ? [] : this.chips(row.tasks),
      tokens: spent ? fmtTok(spent) : '',
      now: (!folded && lead && (lead.error || (state?.tone === 'run' && (lead.activity || lead.summary)))) || '',
      bars: (row.open ? [] : row.chains).flatMap((chain, line) => this.bars(chain, folded && row.kind !== 'more' ? line : null, row)),
      strip: Math.min(row.chains.length, 24) * FILL.line + FILL.gap,
      picked: row.kind === 'agent' && (!folded && row.tasks.some((t) => t.id === this.shown())),
      upstream: row.kind === 'agent' && (row.tasks.some((t) => upstream.has(t.id))),
    };
  }

  /** One for each different model on the row. The one at work beats; the others then shrink to make room for what it is doing. */
  private chips(tasks: readonly TaskRow[]): Chip[] {
    const chips = new Map<string, Chip>();
    for (const t of tasks) {
      if (!t.model) continue;
      const key = `${t.provider ?? ''} ${t.model}`;
      const busy = agentState(t).tone === 'run' || !!chips.get(key)?.busy;
      chips.set(key, { key, provider: t.provider ?? '', model: t.model, busy, iconOnly: false });
    }
    const all = [...chips.values()];
    return all.some((c) => c.busy) ? all.map((c) => ({ ...c, iconOnly: !c.busy })) : all;
  }

  private timeOf(tasks: readonly TaskRow[], lead: TaskRow, tone: Tone, quietFor: number | undefined): string {
    if (quietFor !== undefined) return shortDur(quietFor * 1000);
    if (tone === 'run') return lead.startedMs ? shortDur(this.nowMs() - lead.startedMs) : '';
    if (tone !== 'done') return '';
    const ran = tasks.filter((t) => t.startedMs && t.durationMs);
    if (!ran.length) return '';
    const from = Math.min(...ran.map((t) => t.startedMs ?? 0));
    return shortDur(Math.max(...ran.map((t) => (t.startedMs ?? 0) + (t.durationMs ?? 0))) - from);
  }

  /** No bar for an agent with no start, or one that ran before this attempt began. */
  private bars(chain: readonly TaskRow[], line: number | null, row: TreeRow): Bar[] {
    const start = this.startMs();
    const span = this.clockEnd() - start;
    const top = line === null ? 0 : line === 0 ? 0 : FILL.gap + ((line - 1) * Math.min(row.chains.length, 24) * FILL.line) / row.chains.length;
    return chain.flatMap((t) => {
      const { tone } = agentState(t);
      const running = t.state === 'running';
      if (!t.startedMs || t.startedMs < start || !(running || t.durationMs)) return [];
      const end = running ? (this.endMs() ?? this.nowMs()) : t.startedMs + (t.durationMs ?? 0);
      return [{ id: t.id, left: ((t.startedMs - start) / span) * 100, width: Math.max(0, ((end - t.startedMs) / span) * 100), top, tone }];
    });
  }
}
