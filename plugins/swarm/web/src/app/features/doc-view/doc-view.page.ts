import { Component, DestroyRef, ElementRef, computed, effect, inject, input, linkedSignal, untracked, viewChild } from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { Router, RouterLink } from '@angular/router';
import { TokenService } from '../../core/auth/token.service';
import { ThemeService } from '../../core/layout/theme.service';
import { runStatus } from '../../core/live/agent-state';
import { runEnded } from '../../core/live/live-math';
import { runTitle } from '../../core/names';
import { RunDetailState } from '../../state/run-detail.state';
import { BackLinkComponent } from '../../ui/back-link.component';
import { NoticeComponent } from '../../ui/notice.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { SkeletonComponent } from '../../ui/skeleton.component';
import { StateIconComponent } from '../../ui/state-icon.component';

type Kind = 'digest' | 'report';

@Component({
  selector: 'swarm-doc-view-page',
  imports: [BackLinkComponent, NoticeComponent, RouterLink, SegSwitcherComponent, SkeletonComponent, StateIconComponent],
  templateUrl: './doc-view.page.html',
  styleUrl: './doc-view.page.scss',
})
export class DocViewPage {
  /** From the address. */
  readonly project = input.required<string>();
  readonly name = input.required<string>();
  /** From the route. */
  readonly kind = input.required<Kind>();

  readonly runTitle = runTitle;
  readonly detail = inject(RunDetailState);
  private readonly theme = inject(ThemeService);
  private readonly tokens = inject(TokenService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly router = inject(Router);

  private readonly frame = viewChild<ElementRef<HTMLIFrameElement>>('frame');
  /** In the next frame: a new height can bring the scroll bar, which changes the width again within this one. */
  private readonly resized = new ResizeObserver(() => requestAnimationFrame(() => this.fit()));

  readonly status = computed(() => runStatus(this.detail.run() ?? { tasks: [] }));
  readonly ended = computed(() => runEnded(this.detail.run()));
  private readonly kinds = computed<Kind[]>(() => {
    const run = this.detail.run();
    return [...(run?.digestPath ? (['digest'] as const) : []), ...(run?.reportPath || run?.reportHtmlPath ? (['report'] as const) : [])];
  });
  readonly has = computed(() => this.kinds().includes(this.kind()));
  readonly views = computed<SegOption[]>(() =>
    this.kinds().length < 2
      ? []
      : [
          { value: 'digest', label: 'Digest', link: ['/run', this.project(), this.name(), 'digest'], inPlace: true },
          { value: 'report', label: 'Report', link: ['/run', this.project(), this.name(), 'report'], inPlace: true },
        ],
  );

  private readonly address = computed(() =>
    this.tokens.withToken(`/api/runs/${encodeURIComponent(this.project())}/${encodeURIComponent(this.name())}/${this.kind()}`),
  );
  /** The address holds only what this page put there, and the frame may not run scripts. */
  readonly url = computed(() => this.sanitizer.bypassSecurityTrustResourceUrl(this.address()));
  readonly page = linkedSignal<string, 'loading' | 'open' | 'failed'>({ source: this.address, computation: () => 'loading' });

  constructor() {
    effect(() => {
      const project = this.project();
      const name = this.name();
      untracked(() => this.detail.watch(project, name));
    });
    // The run list knows only that there is something to read, and links to the digest.
    effect(() => {
      if (this.kind() === 'digest' && this.kinds().length === 1 && !this.has()) {
        void this.router.navigate(['/run', this.project(), this.name(), 'report'], { replaceUrl: true });
      }
    });
    effect(() => {
      const theme = this.theme.theme();
      const root = this.page() === 'open' ? this.inside() : null;
      if (root) root.dataset['theme'] = theme;
    });
    inject(DestroyRef).onDestroy(() => {
      this.resized.disconnect();
      this.detail.stop();
    });
  }

  /** The theme goes on before the page is measured or shown: its margins depend on it. An error answers with JSON, not a page. */
  loaded(): void {
    const root = this.inside();
    // A browser may first report the empty frame it starts with.
    if (root?.ownerDocument.URL === 'about:blank') return;
    if (!root || root.ownerDocument.contentType !== 'text/html') {
      this.page.set('failed');
      return;
    }
    root.dataset['theme'] = this.theme.theme();
    this.resized.disconnect();
    // The frame, not the page in it: Chrome can miss a change in another document.
    this.resized.observe(this.frame()!.nativeElement);
    this.fit();
    this.page.set('open');
  }

  /** As tall as what is in it, so the screen has one scroll bar. Rounded up: a part of a pixel would be cut off. */
  private fit(): void {
    const root = this.inside();
    if (root) this.frame()!.nativeElement.style.height = `${Math.ceil(root.getBoundingClientRect().height)}px`;
  }

  private inside(): HTMLElement | null {
    return this.frame()?.nativeElement.contentDocument?.documentElement ?? null;
  }
}
