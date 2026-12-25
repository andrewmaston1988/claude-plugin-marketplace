import { Component, ElementRef, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { RunDetail, RunTemplate } from '../core/api/models';
import { ThemeService } from '../core/layout/theme.service';
import { PAGE_VARIABLES, framePage } from '../core/template/frame-page';
import { pageFont } from '../core/template/page-font';
import { TemplateRun, answeredAgents, templateRun } from '../core/template/template-run';
import { RunAnswersState } from '../state/run-answers.state';
import { SkeletonComponent } from './skeleton.component';

const HEIGHT = { least: 100, most: 20_000 };
const ERROR_LENGTH = 300;

/**
 * Runs a template in a sealed frame and keeps it up to date.
 * The seal has four parts, each needed: `sandbox` without `allow-same-origin`, a blob address and never
 * `srcdoc` (which shows the page our address, access code included), the policy in `framePage`, and
 * `frame-src` in `index.html`.
 */
@Component({
  selector: 'swarm-template-frame',
  imports: [SkeletonComponent],
  providers: [RunAnswersState],
  templateUrl: './template-frame.component.html',
  styleUrl: './template-frame.component.scss',
  host: { '(window:message)': 'receive($event)' },
})
export class TemplateFrameComponent {
  private readonly answers = inject(RunAnswersState);
  private readonly theme = inject(ThemeService).theme;
  private readonly sanitizer = inject(DomSanitizer);

  readonly run = input.required<RunDetail>();
  readonly template = input.required<RunTemplate>();
  /** The id of an agent the page asked to open. */
  readonly open = output<string>();

  private readonly frame = viewChild<ElementRef<HTMLIFrameElement>>('frame');
  readonly address = signal<SafeResourceUrl | null>(null);
  readonly height = signal(0);
  readonly error = signal<string | null>(null);

  private readonly view = computed(() => templateRun(this.run(), this.template().reads, this.answers.answers()));
  /** Counts the times the page said it is ready: a page that reloads itself starts with nothing. */
  private readonly ready = signal(0);
  private sent = { page: 0, agents: '', answers: new Map<string, unknown>() };

  constructor() {
    effect((onCleanup) => {
      const url = URL.createObjectURL(new Blob([framePage(this.template().html)], { type: 'text/html;charset=utf-8' }));
      this.address.set(this.sanitizer.bypassSecurityTrustResourceUrl(url));
      onCleanup(() => URL.revokeObjectURL(url));
    });
    effect(() => {
      const run = this.run();
      const finished = answeredAgents(run, this.template().reads);
      untracked(() => this.answers.want(run.project, run.name, finished));
    });
    effect(() => {
      const scheme = this.theme();
      if (!this.ready()) return;
      const style = getComputedStyle(document.documentElement);
      const variables = Object.fromEntries(PAGE_VARIABLES.map((name) => [name, style.getPropertyValue(name).trim()]));
      this.send({ kind: 'look', scheme, variables });
    });
    effect(() => {
      const page = this.ready();
      if (page) this.sendRun(page, this.view());
    });
    effect(() => {
      if (!this.ready()) return;
      // Without the font files the page keeps the system font.
      pageFont('Figtree Variable').then((faces) => this.send({ kind: 'font', faces }), () => undefined);
    });
  }

  protected receive({ source, data }: MessageEvent): void {
    const page = this.frame()?.nativeElement.contentWindow;
    if (!page || source !== page || typeof data !== 'object' || data === null) return;
    if (data.kind === 'ready') {
      this.error.set(null);
      this.ready.update((n) => n + 1);
    } else if (data.kind === 'height' && Number.isFinite(data.height)) {
      this.height.set(Math.min(HEIGHT.most, Math.max(HEIGHT.least, data.height)));
    } else if (data.kind === 'error') {
      this.error.set(String(data.text).slice(0, ERROR_LENGTH));
    } else if (data.kind === 'open' && this.view().agents.some((a) => a.id === data.id)) {
      this.open.emit(data.id);
    }
  }

  /** Every agent's state each time, but only the answers that changed. */
  private sendRun(page: number, { name, state, agents }: TemplateRun): void {
    const before = this.sent.page === page ? this.sent.answers : new Map<string, unknown>();
    const changed = agents.filter((a) => a.answer !== (before.get(a.id) ?? null)).map((a) => [a.id, a.answer] as const);
    const states = agents.map(({ answer: _, ...rest }) => rest);
    const key = JSON.stringify([name, state, states]);
    if (this.sent.page === page && this.sent.agents === key && !changed.length) return;
    this.sent = { page, agents: key, answers: new Map(agents.map((a) => [a.id, a.answer])) };
    this.send({ kind: 'run', name, state, agents: states, changed });
  }

  /** The sealed page has no address of its own to name, so `*` is the only target it can have. */
  private send(message: object): void {
    this.frame()?.nativeElement.contentWindow?.postMessage(message, '*');
  }
}
