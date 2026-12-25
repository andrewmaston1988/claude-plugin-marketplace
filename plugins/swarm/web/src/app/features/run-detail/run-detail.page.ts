import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject, linkedSignal, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { TaskRow } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { Tone, StateFilter, countText, filterOf, isAgent } from '../../core/live/agent-state';
import { fmtTok, runEndMs, shortDur, workTokens } from '../../core/live/live-math';
import { runTitle } from '../../core/names';
import { StateIconComponent } from '../../ui/state-icon.component';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { AgentViewComponent } from '../../ui/agent-view.component';
import { RunTreeComponent } from '../../ui/run-tree.component';
import { TreeToolsComponent } from '../../ui/tree-tools.component';
import { SkeletonComponent } from '../../ui/skeleton.component';

/** Below this a filter would cost more room than it saves. */
const TOOLS_FROM = 9;

@Component({
  selector: 'swarm-run-detail-page',
  standalone: true,
  imports: [SkeletonComponent, StateIconComponent, RouterLink, AgentViewComponent, RunTreeComponent, TreeToolsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-detail.page.html',
  styleUrl: './run-detail.page.scss',
})
export class RunDetailPage implements OnDestroy {
  readonly runTitle = runTitle;
  readonly detail = inject(RunDetailState);
  readonly estate = inject(EstateState);
  readonly layout = inject(LayoutService);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.paramMap);
  private readonly query = toSignal(this.route.queryParamMap);

  readonly filter = signal<StateFilter>('all');
  readonly find = signal('');

  /** `focus` is what older links use. */
  readonly picked = computed(() => this.query()?.get('agent') ?? this.query()?.get('focus') ?? null);
  readonly conflictDirs = computed(() => this.detail.conflict()?.conflict ?? this.detail.conflict()?.dirs ?? []);
  readonly hasTools = computed(() => (this.detail.run()?.tasks.length ?? 0) >= TOOLS_FROM);
  readonly endMs = computed(() => runEndMs(this.detail.run()));

  /** Chosen once per run, so the panel does not jump about while agents come and go. */
  private readonly firstShown = linkedSignal<{ run: string; tasks: TaskRow[] }, { run: string; id: string } | null>({
    source: () => ({ run: `${this.detail.run()?.project}/${this.detail.run()?.name}`, tasks: this.detail.run()?.tasks ?? [] }),
    computation: ({ run, tasks }, before) => {
      if (before?.value?.run === run) return before.value;
      const pick = tasks.find((t) => filterOf(t) === 'failed') ?? tasks.find((t) => filterOf(t) === 'working') ?? tasks.filter(isAgent).at(-1) ?? tasks.at(-1);
      return pick ? { run, id: pick.id } : null;
    },
  });
  readonly shown = computed(() => (this.layout.isDesktop() ? (this.picked() ?? this.firstShown()?.id ?? null) : null));

  /** "Finished, 12 done" says it twice, so a clean finish gives the number of agents. */
  readonly counts = computed(() => {
    const tasks = this.detail.run()?.tasks ?? [];
    const clean = this.endMs() && tasks.length > 0 && tasks.every((t) => t.state === 'ok');
    return clean ? `${tasks.length} agent${tasks.length === 1 ? '' : 's'}` : countText(tasks);
  });
  readonly status = computed<{ tone: Tone; word: string }>(() => {
    const r = this.detail.run();
    if (r?.stoppedMs) return { tone: 'bad', word: 'Stopped by hand' };
    if (r?.abortedMs) return { tone: 'bad', word: 'Cut off: swarm stopped running' };
    if (!this.endMs()) return { tone: 'run', word: 'Running' };
    return r?.tasks.some((t) => filterOf(t) === 'failed') ? { tone: 'bad', word: 'Finished with failures' } : { tone: 'done', word: 'Finished' };
  });
  readonly timing = computed(() => {
    const r = this.detail.run();
    if (!r) return '';
    const end = this.endMs();
    if (!end) return `${shortDur(this.estate.nowMs() - r.startedMs)} so far`;
    const at = new Date(end).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    return `Took ${shortDur(r.durationMs ?? end - r.startedMs)}, ended ${at}`;
  });
  readonly spend = computed(() => {
    const r = this.detail.run();
    if (!r) return '';
    const total = r.tasks.reduce((sum, t) => sum + workTokens(t.tokens), 0) || workTokens(r.totals?.tokens ?? r.tokens);
    return [total ? `${fmtTok(total)} tokens` : '', r.costText ?? ''].filter(Boolean).join(', ');
  });

  constructor() {
    effect(() => {
      const project = this.params()?.get('project');
      const name = this.params()?.get('name');
      if (project && name) this.detail.watch(project, name);
    });
  }

  ngOnDestroy(): void {
    this.detail.stop();
  }
}
