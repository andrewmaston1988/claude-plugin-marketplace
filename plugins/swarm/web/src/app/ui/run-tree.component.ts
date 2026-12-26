import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, afterRenderEffect, computed, input, output, viewChildren } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TaskRow } from '../core/api/models';
import { linkScroll } from '../core/layout/link-scroll';
import { StateFilter, Tone, agentState, countText, modelOf, runsAfter } from '../core/live/agent-state';
import { baseModel, fmtTok, shortDur, workTokens } from '../core/format';
import { ChevronComponent } from './chevron.component';
import { ProviderChipComponent } from './provider-chip.component';
import { humanLabel } from '../core/names';
import { RAIL_X, FILL, TreeRow, buildRunTree, dotY, linesHeight, nowText, spokesman, stripHeight } from '../core/run-tree/run-tree';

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

interface Logo {
  provider: string;
  models: string;
  busy: boolean;
}

interface RowView extends TreeRow {
  link: string[];
  query: { agent: string } | null;
  tone: Tone;
  word: string;
  time: string;
  counts: string;
  logos: Logo[];
  tokens: string;
  /** What a working agent is doing, or why a failed one failed. A group is not an agent, so it has none. */
  now: string;
  bars: Bar[];
  strip: number;
  picked: boolean;
  upstream: boolean;
}

const TICK_STEPS = [30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 14_400, 28_800, 86_400].map((s) => s * 1000);
/** Tail width (%) reserved on a live track when waiting lines sit after the running edge. */
const WAIT_SLICE = 5;

const tickText = (ms: number): string => (ms === 0 ? 'Start' : shortDur(ms));

@Component({
  selector: 'swarm-run-tree',
  imports: [NgTemplateOutlet, RouterLink, ChevronComponent, ProviderChipComponent],
  templateUrl: './run-tree.component.html',
  styleUrl: './run-tree.component.scss',
  host: { '[class.compact]': 'compact()' },
})
export class RunTreeComponent {
  private readonly lines = viewChildren<ElementRef<HTMLElement>>('line');
  readonly label = humanLabel;
  readonly linkScroll = linkScroll;
  readonly tasks = input.required<readonly TaskRow[]>();
  readonly runLink = input.required<string[]>();
  readonly startMs = input.required<number>();
  /** Null while the run is live. */
  readonly endMs = input.required<number | null>();
  readonly nowMs = input.required<number>();
  readonly quietWarnMs = input<number | null>();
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

  private broughtIn: string | null = null;

  constructor() {
    // Once for each agent picked, so a live run does not pull the page back on every update.
    afterRenderEffect(() => {
      const id = this.picked();
      const at = id === this.broughtIn ? -1 : this.tree().rows.findIndex((r) => r.kind === 'agent' && r.tasks.some((t) => t.id === id));
      if (at < 0) return;
      this.broughtIn = id;
      this.lines()[at]?.nativeElement.scrollIntoView?.({ block: 'nearest' });
    });
  }

  private readonly clockEnd = computed(() => {
    const ends = this.tasks().map((t) => (t.startedMs && t.durationMs ? t.startedMs + t.durationMs : 0));
    return Math.max(this.endMs() ?? this.nowMs(), this.startMs() + 1000, ...ends);
  });

  private readonly hasWaiting = computed(
    () =>
      this.endMs() === null &&
      this.tree().rows.some(
        (r) => r.kind !== 'agent' && r.kind !== 'more' && !r.open && r.chains.some((c) => c.every((t) => agentState(t).tone === 'wait')),
      ),
  );

  private readonly barScale = computed(() => (this.hasWaiting() ? 100 - WAIT_SLICE : 100));

  /** Time since the run started, ending on how long the whole run took. */
  readonly ticks = computed(() => {
    const span = this.clockEnd() - this.startMs();
    const scale = this.barScale();
    const step = TICK_STEPS.find((s) => span / s <= (this.compact() ? 4 : 6)) ?? span;
    const out: { at: number; text: string }[] = [];
    for (let ms = 0; ms <= span; ms += step) {
      const ratio = ms / span;
      if (ratio <= 0.8) out.push({ at: ratio * scale, text: tickText(ms) });
    }
    return [...out, { at: scale, text: shortDur(span) }];
  });

  readonly rows = computed<RowView[]>(() => {
    const shown = this.tasks().find((t) => t.id === this.shown());
    const upstream = new Set(runsAfter(shown));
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
      link: this.compact() ? [...this.runLink(), 'leaf', lead?.id ?? ''] : [],
      query: this.compact() ? null : { agent: lead?.id ?? '' },
      tone: state?.tone ?? 'skip',
      word: state?.word ?? '',
      time: state && lead ? this.timeOf(row.tasks, lead, state.tone, state.quietFor) : '',
      counts: folded ? countText(row.tasks, 2) : '',
      logos: row.kind === 'more' ? [] : this.logos(row.tasks),
      tokens: spent ? fmtTok(spent) : '',
      now: folded ? '' : nowText(row.tasks),
      bars: (row.open ? [] : row.chains).flatMap((chain, line) => this.bars(chain, folded && row.kind !== 'more' ? line : null, row)),
      strip: stripHeight(row.chains.length),
      picked: row.kind === 'agent' && (!folded && row.tasks.some((t) => t.id === this.shown())),
      upstream: row.kind === 'agent' && (row.tasks.some((t) => upstream.has(t.id))),
    };
  }

  /** One for each provider on the row, beating while any of its agents works. The model names are for a screen reader. */
  private logos(tasks: readonly TaskRow[]): Logo[] {
    const ran = tasks.filter((t) => t.provider && t.kind !== 'agentless');
    return [...new Set(ran.map((t) => t.provider ?? ''))].filter(Boolean).map((provider) => {
      const own = ran.filter((t) => t.provider === provider);
      return {
        provider,
        models: [...new Set(own.filter(modelOf).map((t) => baseModel(t.model)))].join(', '),
        busy: own.some((t) => agentState(t).tone === 'run'),
      };
    });
  }

  private timeOf(tasks: readonly TaskRow[], lead: TaskRow, tone: Tone, quietFor: number | undefined): string {
    if (quietFor !== undefined) return shortDur(quietFor * 1000);
    if (tone === 'run') return lead.startedMs ? shortDur(this.nowMs() - lead.startedMs) : '';
    if (tone !== 'done') return '';
    const ran = tasks.filter((t) => t.startedMs && t.durationMs);
    if (ran.length) {
      const from = Math.min(...ran.map((t) => t.startedMs ?? 0));
      return shortDur(Math.max(...ran.map((t) => (t.startedMs ?? 0) + (t.durationMs ?? 0))) - from);
    }
    const reused = tasks.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
    return reused ? shortDur(reused) : '';
  }

  /** No bar for an agent with no start, or one that ran before this attempt began. In a folded row, a waiting line sits as a short grey sliver at the right edge where it will start next. */
  private bars(chain: readonly TaskRow[], line: number | null, row: TreeRow): Bar[] {
    const start = this.startMs();
    const span = this.clockEnd() - start;
    const scale = this.barScale();
    const top = line === null ? 0 : line === 0 ? 0 : FILL.gap + ((line - 1) * linesHeight(row.chains.length)) / row.chains.length;
    if (line !== null && this.endMs() === null && chain.every((t) => agentState(t).tone === 'wait')) {
      return [{ id: chain[0].id, left: scale, width: WAIT_SLICE, top, tone: 'wait' }];
    }
    return chain.flatMap((t) => {
      const { tone } = agentState(t);
      const running = t.state === 'running';
      if (!t.startedMs || t.startedMs < start || !(running || t.durationMs)) return [];
      const end = running ? (this.endMs() ?? this.nowMs()) : t.startedMs + (t.durationMs ?? 0);
      return [{ id: t.id, left: ((t.startedMs - start) / span) * scale, width: Math.max(0, ((end - t.startedMs) / span) * scale), top, tone }];
    });
  }
}
