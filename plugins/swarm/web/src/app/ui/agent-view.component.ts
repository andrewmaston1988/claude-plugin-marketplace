import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { catchError, of, throwError } from 'rxjs';
import { LeafDetail, RunDetail } from '../core/api/models';
import { SwarmApiService } from '../core/api/swarm-api.service';
import { linkScroll } from '../core/layout/link-scroll';
import { agentState, modelOf } from '../core/live/agent-state';
import { LIVE_STATES, fmtTok, shortDur, workTokens } from '../core/live/live-math';
import { humanLabel } from '../core/names';
import { chainName, lineOf, placeOf } from '../core/run-tree/run-tree';
import { readResult } from '../core/results/read-result';
import { JsonChunk, splitJson } from '../core/results/split-json';
import { ProseComponent } from './prose.component';
import { StateIconComponent } from './state-icon.component';
import { ResultSectionComponent } from './result-section.component';
import { ProviderChipComponent } from './provider-chip.component';
import { SegSwitcherComponent } from './seg-switcher.component';
import { SkeletonComponent } from './skeleton.component';

const LINKS_SHOWN = 6;
function resultParts(leaf: LeafDetail | null): JsonChunk[] {
  if (!leaf) return [];
  if (leaf.outputJson && typeof leaf.outputJson === 'object') return [{ kind: 'json', value: leaf.outputJson }];
  if (leaf.output && typeof leaf.output === 'object') return [{ kind: 'json', value: leaf.output }];
  const text = leaf.output != null ? String(leaf.output) : (leaf.text ?? '');
  return text ? splitJson(text) : [];
}

@Component({
  selector: 'swarm-agent-view',
  standalone: true,
  imports: [SkeletonComponent, RouterLink, ProseComponent, ProviderChipComponent, ResultSectionComponent, SegSwitcherComponent, StateIconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './agent-view.component.html',
  styleUrl: './agent-view.component.scss',
})
export class AgentViewComponent {
  readonly linkScroll = linkScroll;
  readonly modelOf = modelOf;
  private readonly api = inject(SwarmApiService);

  readonly run = input.required<RunDetail>();
  readonly agentId = input.required<string>();
  readonly nowMs = input.required<number>();
  /** In the side panel the links pick another agent; on its own page they open that agent's page. */
  readonly panel = input(false);

  readonly task = computed(() => this.run().tasks.find((t) => t.id === this.agentId()) ?? null);
  readonly live = computed(() => LIVE_STATES.has(this.task()?.state ?? ''));

  /** A string, so the poll that replaces the run object every few seconds does not refetch; the agent ending does. */
  private readonly key = computed(() => JSON.stringify([this.run().project, this.run().name, this.agentId(), this.live()]));

  private readonly detail = rxResource({
    params: () => this.key(),
    stream: ({ params }) => {
      const [project, name, id] = JSON.parse(params) as [string, string, string];
      return this.api.getLeaf(project, name, id).pipe(
        catchError((err: unknown) => (err instanceof HttpErrorResponse && err.status === 404 ? of(null) : throwError(() => err))),
      );
    },
  });

  /** Keeps the last answer for the same agent on screen while a fresh one loads. */
  readonly leaf = linkedSignal<{ id: string; value: LeafDetail | null }, LeafDetail | null>({
    source: () => ({ id: this.agentId(), value: this.detail.hasValue() ? (this.detail.value() ?? null) : null }),
    computation: (now, before) => now.value ?? (before?.source.id === now.id ? before.value : null),
  });
  readonly loading = computed(() => this.detail.isLoading() && !this.leaf());
  readonly loadError = computed(() => (this.detail.error() ? 'Could not load this agent.' : null));

  readonly raw = linkedSignal({ source: this.agentId, computation: () => false });
  readonly allLinks = signal(false);

  readonly state = computed(() => {
    const t = this.task();
    return t ? agentState(t, this.nowMs(), this.run().quietWarnMs) : null;
  });

  readonly stateLine = computed(() => {
    const t = this.task();
    const s = this.state();
    if (!t || !s) return '';
    const took = t.durationMs != null ? shortDur(t.durationMs) : '';
    if (s.quietFor !== undefined) return `Quiet for ${shortDur(s.quietFor * 1000)}`;
    if (s.tone === 'run') return t.startedMs ? `Working for ${shortDur(this.nowMs() - t.startedMs)}` : 'Working';
    if (s.word === 'Kept') return 'Kept from an earlier attempt';
    if (s.word === 'Not needed') return 'Not needed: its condition was false';
    if (s.word === 'Blocked') return 'Never started: one before it failed';
    if (s.word === 'Done') return took ? `Done in ${took}` : 'Done';
    if (s.tone === 'bad') return took ? `${s.word} after ${took}` : s.word;
    return s.word;
  });

  private readonly line = computed(() => lineOf(this.run().tasks, this.agentId()));
  readonly rowId = computed(() => this.line()[0]?.id ?? this.agentId());
  readonly busy = computed(() => this.line().some((t) => agentState(t).tone === 'run'));
  readonly place = computed(() => placeOf(this.run().tasks, this.agentId()));
  readonly title = computed(() => humanLabel(this.place().name));
  readonly track = computed(() => humanLabel(this.place().track));
  /** Agents that ran one after another: one tab each, named by what sets them apart. */
  readonly steps = computed(() => {
    const line = this.line();
    if (line.length < 2) return [];
    const shared = chainName(line);
    return line.map(({ id, provider }) => ({
      value: id,
      provider,
      label: humanLabel(id.endsWith(`-${shared}`) ? id.slice(0, -shared.length - 1) : id),
      link: this.linkTo(id),
      queryParams: this.panel() ? { agent: id } : null,
      inPlace: true,
    }));
  });
  readonly step = computed(() => this.steps().findIndex((s) => s.value === this.agentId()));
  readonly tokens = computed(() => {
    const tokens = this.leaf()?.tokens ?? this.task()?.tokens;
    return workTokens(tokens) ? fmtTok(tokens) : '';
  });

  readonly prompt = computed(() => this.leaf()?.prompt ?? '');

  readonly error = computed(() => this.leaf()?.error ?? this.task()?.error ?? null);
  readonly parts = computed(() => resultParts(this.leaf()));
  readonly answers = computed(() => this.parts().map((p) => (p.kind === 'json' ? { view: readResult(p.value), text: '' } : { view: null, text: p.text ?? '' })));
  readonly structured = computed(() => this.parts().some((p) => p.kind === 'json'));
  readonly rawText = computed(() => {
    const l = this.leaf();
    const value = l?.output ?? l?.outputJson ?? l?.text ?? '';
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  });

  readonly facts = computed(() => {
    const t = this.task();
    const l = this.leaf();
    const tokens = l?.tokens ?? t?.tokens;
    const turns = l?.numTurns ?? t?.numTurns ?? l?.turns ?? t?.turns;
    const out: { label: string; value: string }[] = [];
    if (turns != null) out.push({ label: 'Turns', value: String(turns) });
    if (tokens && typeof tokens === 'object' && tokens.output) {
      out.push({ label: 'Read in', value: fmtTok((tokens.input ?? 0) + (tokens.cacheCreation ?? 0)) }, { label: 'Written', value: fmtTok(tokens.output) });
    }
    const cost = l?.costText ?? t?.costText;
    if (cost) out.push({ label: 'Cost', value: cost });
    if (t && modelOf(t)) out.push({ label: 'Model', value: modelOf(t) });
    out.push({ label: 'Agent', value: this.agentId() }, { label: 'Run', value: this.run().name });
    return out;
  });

  readonly links = computed(() => {
    const t = this.task();
    const id = this.agentId();
    const feeds = t?.feeds?.length ? t.feeds : this.run().tasks.filter((o) => (o.after ?? o.dependsOn ?? []).includes(id)).map((o) => o.id);
    return [
      { label: 'Runs after', ids: t?.after ?? t?.dependsOn ?? [] },
      { label: 'Feeds', ids: feeds },
    ]
      .filter((g) => g.ids.length > 0)
      .map((g) => ({ ...g, shown: this.allLinks() ? g.ids : g.ids.slice(0, LINKS_SHOWN), more: this.allLinks() ? 0 : Math.max(0, g.ids.length - LINKS_SHOWN) }));
  });

  linkTo(id: string): string[] {
    return this.panel() ? [] : ['/run', this.run().project, this.run().name, 'leaf', id];
  }
}
