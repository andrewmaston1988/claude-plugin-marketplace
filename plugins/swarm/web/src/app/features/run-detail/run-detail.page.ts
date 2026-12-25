import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject, input, linkedSignal, signal, untracked } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { catchError, of, retry, throwError, timer } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { TaskRow } from '../../core/api/models';
import { SwarmApiService } from '../../core/api/swarm-api.service';
import { LayoutService } from '../../core/layout/layout.service';
import { StateFilter, countText, filterOf, isAgent, runStatus } from '../../core/live/agent-state';
import { fmtTok, shortDur, whenText, workTokens } from '../../core/format';
import { reconnectDelay, runEndMs } from '../../core/live/live-math';
import { runTitle } from '../../core/names';
import { StateIconComponent } from '../../ui/state-icon.component';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { NoticeComponent } from '../../ui/notice.component';
import { AgentViewComponent } from '../../ui/agent-view.component';
import { RunTreeComponent } from '../../ui/run-tree.component';
import { TreeToolsComponent } from '../../ui/tree-tools.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { SkeletonComponent } from '../../ui/skeleton.component';
import { TemplateFrameComponent } from '../../ui/template-frame.component';

/** Below this a filter would cost more room than it saves. */
const TOOLS_FROM = 9;

@Component({
  selector: 'swarm-run-detail-page',
  standalone: true,
  imports: [NoticeComponent, SkeletonComponent, StateIconComponent, RouterLink, AgentViewComponent, RunTreeComponent, TreeToolsComponent, SegSwitcherComponent, TemplateFrameComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-detail.page.html',
  styleUrl: './run-detail.page.scss',
})
export class RunDetailPage implements OnDestroy {
  /** From the address. `focus` is what older links use for `agent`. */
  readonly project = input.required<string>();
  readonly name = input.required<string>();
  readonly agent = input<string>();
  readonly focus = input<string>();
  readonly view = input<string>();

  readonly runTitle = runTitle;
  readonly detail = inject(RunDetailState);
  readonly estate = inject(EstateState);
  readonly layout = inject(LayoutService);
  private readonly router = inject(Router);
  private readonly api = inject(SwarmApiService);

  readonly filter = signal<StateFilter>('all');
  readonly find = signal('');

  readonly picked = computed(() => this.agent() ?? this.focus() ?? null);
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
    const agents = tasks.filter(isAgent).length;
    return clean ? `${agents} agent${agents === 1 ? '' : 's'}` : countText(tasks);
  });
  readonly status = computed(() => runStatus(this.detail.run() ?? { tasks: [] }));
  readonly timing = computed(() => {
    const r = this.detail.run();
    if (!r) return '';
    const end = this.endMs();
    if (!end) return `${shortDur(this.estate.nowMs() - r.startedMs)} so far`;
    return `Took ${shortDur(r.durationMs ?? end - r.startedMs)}, ended ${whenText(end, this.estate.nowMs())}`;
  });
  readonly spend = computed(() => {
    const r = this.detail.run();
    if (!r) return '';
    const total = r.tasks.reduce((sum, t) => sum + workTokens(t.tokens), 0) || workTokens(r.totals?.tokens ?? r.tokens);
    return [total ? `${fmtTok(total)} tokens` : '', r.costText ?? ''].filter(Boolean).join(', ');
  });

  /** 404: this run has no page of its own. Anything else is the server's trouble, and a finished run asks for nothing more by itself, so keep trying. */
  private readonly templateLoad = rxResource({
    params: () => ({ project: this.project(), name: this.name() }),
    stream: ({ params }) =>
      this.api.getTemplate(params.project, params.name).pipe(
        retry({
          delay: (err: unknown, tries) => {
            const none = err instanceof HttpErrorResponse && err.status === 404;
            this.templateFailing.set(!none);
            return none ? throwError(() => err) : timer(reconnectDelay(tries - 1));
          },
        }),
        catchError(() => of(null)),
      ),
  });
  /** Until the page or a 404 arrives, or another run is opened. */
  readonly templateFailing = linkedSignal({ source: () => ({ run: `${this.project()}/${this.name()}`, status: this.templateLoad.status() }), computation: () => false });
  readonly template = computed(() => (this.templateLoad.hasValue() ? this.templateLoad.value() : null));
  readonly templateShown = computed(() => this.view() === 'template' && !!this.template());
  readonly views = computed<SegOption[]>(() => {
    const run = this.detail.run();
    const template = this.template();
    if (!run || !template) return [];
    const link = ['/run', run.project, run.name];
    const agent: Record<string, string> = this.picked() ? { agent: this.picked()! } : {};
    return [
      { value: 'agents', label: 'Agents', link, queryParams: agent, inPlace: true },
      { value: 'template', label: template.title, link, queryParams: { ...agent, view: 'template' }, inPlace: true },
    ];
  });

  constructor() {
    effect(() => {
      const project = this.project();
      const name = this.name();
      untracked(() => this.detail.watch(project, name));
    });
  }

  /** Beside the tree where there is room for it, else on the agent's own page. Back returns to the template. */
  openAgent(id: string): void {
    const run = this.detail.run();
    if (!run) return;
    const link = ['/run', run.project, run.name];
    if (this.layout.isDesktop()) void this.router.navigate(link, { queryParams: { agent: id } });
    else void this.router.navigate([...link, 'leaf', id], { queryParams: { view: 'template' } });
  }

  ngOnDestroy(): void {
    this.detail.stop();
  }
}
