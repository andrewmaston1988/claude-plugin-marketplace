import { ChangeDetectionStrategy, Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { TokenService } from '../core/auth/token.service';
import { LayoutService } from '../core/layout/layout.service';
import { agoText } from '../core/live/live-math';
import { SseService } from '../core/live/sse.service';
import { AnalyticsState } from '../state/analytics.state';
import { EstateState } from '../state/estate.state';
import { TROPHY_METALS } from '../ui/trophy-badge.component';

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

interface Crumb {
  label: string;
  link?: string[];
}

type NavTab = 'overview' | 'runs' | 'usage' | 'perf' | 'cost';

@Component({
  selector: 'swarm-shell',
  standalone: true,
  imports: [RouterOutlet, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg width="0" height="0" style="position:absolute" aria-hidden="true">
      <defs>
        <filter id="tr-blur" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="5" />
        </filter>
        <linearGradient id="tr-black" x1="0" x2="1">
          <stop offset="0" stop-color="#1a1a1d" />
          <stop offset=".3" stop-color="#3c3c42" />
          <stop offset=".7" stop-color="#222226" />
          <stop offset="1" stop-color="#111114" />
        </linearGradient>
        @for (m of trophyMetals; track m.name) {
          <linearGradient [attr.id]="'tr-' + m.name + '-metal'" x1="0" x2="1">
            @for (stop of m.metalStops; track $index) {
              <stop [attr.offset]="stop.offset" [attr.stop-color]="stop.color" />
            }
          </linearGradient>
          <radialGradient [attr.id]="'tr-' + m.name + '-face'" cx=".3" cy=".2">
            @for (stop of m.faceStops; track $index) {
              <stop [attr.offset]="stop.offset" [attr.stop-color]="stop.color" />
            }
          </radialGradient>
          <g [attr.id]="'trophy-' + m.name">
            <ellipse cx="150" cy="409" rx="105" ry="9" opacity=".18" filter="url(#tr-blur)" />
            <ellipse cx="150" cy="389" rx="91" ry="15" [attr.fill]="m.c.rim" [attr.stroke]="m.c.line" stroke-width="4" />
            <path d="M59 389 L59 402 C59 412 100 419 150 419 C200 419 241 412 241 402 L241 389 C241 398 200 405 150 405 C100 405 59 398 59 389Z" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <path d="M82 329 L91 389 C108 394 128 397 150 397 C172 397 192 394 209 389 L218 329 C196 336 174 339 150 339 C126 339 104 336 82 329Z" fill="url(#tr-black)" stroke="#080808" stroke-width="4" />
            <path d="M96 336 L103 386" stroke="#ffffff" stroke-width="5" stroke-linecap="round" opacity=".12" />
            <path d="M105 350 Q150 355 195 350 L191 380 Q150 387 109 380Z" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="3" />
            <ellipse cx="150" cy="316" rx="79" ry="14" [attr.fill]="m.c.top" [attr.stroke]="m.c.line" stroke-width="4" />
            <path d="M71 316 L71 331 C71 340 106 346 150 346 C194 346 229 340 229 331 L229 316 C229 324 194 330 150 330 C106 330 71 324 71 316Z" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <rect x="116" y="266" width="24" height="44" rx="10" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <rect x="160" y="266" width="24" height="44" rx="10" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <ellipse cx="126" cy="312" rx="22" ry="11" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <ellipse cx="174" cy="312" rx="22" ry="11" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <path d="M150 48V30" [attr.stroke]="m.c.line" stroke-width="8" />
            <circle cx="150" cy="22" r="11" [attr.fill]="'url(#tr-' + m.name + '-face)'" [attr.stroke]="m.c.line" stroke-width="3" />
            <rect x="69" y="48" width="162" height="94" rx="42" [attr.fill]="'url(#tr-' + m.name + '-face)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <rect x="53" y="78" width="25" height="39" rx="12" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <rect x="222" y="78" width="25" height="39" rx="12" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <rect x="91" y="67" width="118" height="56" rx="18" [attr.fill]="m.c.visor" [attr.stroke]="m.c.visorLine" stroke-width="4" />
            <rect x="99" y="75" width="102" height="40" rx="13" [attr.fill]="m.c.glass" opacity=".72" />
            <circle cx="125" cy="95" r="9" [attr.fill]="m.c.eye" />
            <circle cx="175" cy="95" r="9" [attr.fill]="m.c.eye" />
            <rect x="128" y="141" width="44" height="20" rx="7" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <path d="M104 161Q150 145 196 161L207 236Q150 258 93 236Z" [attr.fill]="'url(#tr-' + m.name + '-face)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <circle cx="92" cy="178" r="20" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <circle cx="208" cy="178" r="20" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <path d="M80 187Q62 209 82 231Q94 242 112 232" fill="none" [attr.stroke]="m.c.line" stroke-width="24" stroke-linecap="round" />
            <path d="M80 187Q62 209 82 231Q94 242 112 232" fill="none" [attr.stroke]="'url(#tr-' + m.name + '-metal)'" stroke-width="17" stroke-linecap="round" />
            <path d="M220 187Q238 209 218 231Q206 242 188 232" fill="none" [attr.stroke]="m.c.line" stroke-width="24" stroke-linecap="round" />
            <path d="M220 187Q238 209 218 231Q206 242 188 232" fill="none" [attr.stroke]="'url(#tr-' + m.name + '-metal)'" stroke-width="17" stroke-linecap="round" />
            <circle cx="150" cy="207" r="48" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
            <circle cx="150" cy="207" r="39" [attr.fill]="'url(#tr-' + m.name + '-face)'" [attr.stroke]="m.c.medLine" stroke-width="2" />
            <rect x="128" y="193" width="44" height="28" rx="7" [attr.fill]="m.c.screen" />
            <rect x="135" y="200" width="30" height="14" rx="4" [attr.fill]="m.c.screenLit" />
            <circle cx="143" cy="207" r="3" [attr.fill]="m.c.pupil" />
            <circle cx="157" cy="207" r="3" [attr.fill]="m.c.pupil" />
            <path d="M150 193v-9" [attr.stroke]="m.c.screen" stroke-width="4" />
            <circle cx="150" cy="181" r="4" [attr.fill]="m.c.screen" />
            <path d="M111 245Q150 260 189 245L181 267Q150 278 119 267Z" [attr.fill]="'url(#tr-' + m.name + '-metal)'" [attr.stroke]="m.c.line" stroke-width="4" />
          </g>
        }

        <linearGradient id="coin-edge" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#ffd94d" />
          <stop offset=".28" stop-color="#f3b516" />
          <stop offset=".65" stop-color="#bd6c05" />
          <stop offset="1" stop-color="#7b3900" />
        </linearGradient>
        <radialGradient id="coin-face" cx="32%" cy="22%" r="85%">
          <stop offset="0" stop-color="#fff5a8" />
          <stop offset=".25" stop-color="#ffd94b" />
          <stop offset=".68" stop-color="#efa716" />
          <stop offset="1" stop-color="#c67606" />
        </radialGradient>
        <linearGradient id="coin-robot" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#a75b00" />
          <stop offset="1" stop-color="#713400" />
        </linearGradient>
        <filter id="coin-shadow" x="-30%" y="-50%" width="160%" height="220%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
        <g id="coin">
          <path d="M-55 0 C-55 13-31 24 0 24S55 13 55 0v13 C55 27 31 38 0 38S-55 27-55 13Z" style="fill:var(--coin-edge,url(#coin-edge));stroke:var(--coin-line,#713400)" stroke-width="2" />
          <g style="stroke:var(--coin-line,#713400)" stroke-width="1.2" opacity=".45">
            <line x1="-42" y1="15" x2="-42" y2="27" />
            <line x1="-28" y1="20" x2="-28" y2="33" />
            <line x1="-14" y1="23" x2="-14" y2="36" />
            <line x1="0" y1="24" x2="0" y2="37" />
            <line x1="14" y1="23" x2="14" y2="36" />
            <line x1="28" y1="20" x2="28" y2="33" />
            <line x1="42" y1="15" x2="42" y2="27" />
          </g>
          <ellipse rx="55" ry="24" style="fill:var(--coin-top,#ffc62e);stroke:var(--coin-line,#713400)" stroke-width="2" />
          <ellipse rx="49" ry="20" style="fill:var(--coin-face,url(#coin-face));stroke:var(--coin-line,#d18708)" stroke-width="2" />
          <path d="M-38 -7 A44 17 0 0 1 18 -15" fill="none" stroke="#fff8c4" stroke-width="2.2" stroke-linecap="round" opacity=".55" />
          <ellipse rx="44" ry="16.5" fill="none" style="stroke:var(--coin-line,#ffe76b)" stroke-width="1.5" opacity=".8" />
          <g style="fill:var(--coin-robot,url(#coin-robot));stroke:var(--coin-line,#6f3500)" stroke-width=".7">
            <rect x="-20" y="-9" width="40" height="18" rx="6" />
            <rect x="-25" y="-5" width="6" height="10" rx="2" />
            <rect x="19" y="-5" width="6" height="10" rx="2" />
            <path d="M0-9V-15" />
            <ellipse cy="-16" rx="4" ry="2.7" />
          </g>
          <rect x="-14" y="-5.5" width="28" height="11" rx="3" style="fill:var(--coin-screen,#ffd84b);stroke:var(--coin-line,#a55b00)" stroke-width="1" />
          <circle cx="-7" cy="0" r="2.6" style="fill:var(--coin-eye,#8a4500)" />
          <circle cx="7" cy="0" r="2.6" style="fill:var(--coin-eye,#8a4500)" />
        </g>
      </defs>
    </svg>

    <div class="app-shell">
      <header id="hdr" [class.home]="crumbs().length === 0" [class.flash]="estate.headerFlash()">
        <img class="brand-mobile" [src]="brandImgUrl" alt="swarm" width="44" height="44" />
        <div class="title">
          <b>{{ pageTitle() }}</b>
          @if (estate.toast()) {
            <small class="c-ok" (click)="estate.dismissToast()">{{ estate.toast() }}</small>
          } @else if (crumbs().length > 0) {
            <small>
              @for (c of crumbs(); track $index; let last = $last) {
                @if (c.link) {
                  <a class="crumb" [routerLink]="c.link">{{ c.label }}</a>
                } @else {
                  <span>{{ c.label }}</span>
                }
                @if (!last) { <i>›</i> }
              }
            </small>
          } @else if (headerSub()) {
            <small>{{ headerSub() }}</small>
          }
        </div>
        @if (estate.activeView().name === 'runs' && estate.liveCount() > 0) {
          <a class="livepill" routerLink="/runs">
            <i></i>
            <span>{{ estate.liveCount() }} live</span>
          </a>
        }
      </header>

      <main id="main">
        <router-outlet></router-outlet>
      </main>

      <nav id="nav" class="bnav" aria-label="Primary">
        <div class="brand">
          <img [src]="brandImgUrl" alt="swarm" width="44" height="44" />
          <span>swarm</span>
        </div>

        <a routerLink="/overview" [class.active]="activeTab() === 'overview'" [attr.data-on]="activeTab() === 'overview' ? '1' : null" data-tab="overview">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="7.5" height="7.5" rx="1.6" />
            <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6" />
            <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6" />
            <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6" />
          </svg>
          overview
        </a>

        <a routerLink="/runs" [class.active]="activeTab() === 'runs'" [attr.data-on]="activeTab() === 'runs' ? '1' : null" data-tab="runs">
          <svg viewBox="0 0 24 24">
            <defs>
              <mask id="swarm-mark" style="mask-type:alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
                <image [attr.href]="navMarkUrl" x="0" y="0" width="24" height="24" />
              </mask>
            </defs>
            <rect width="24" height="24" fill="currentColor" mask="url(#swarm-mark)" />
          </svg>
          swarm
          @if (estate.totalRunCount() > 0) {
            <span class="navcount">{{ estate.totalRunCount() }}</span>
          }
        </a>

        <a routerLink="/usage" [class.active]="activeTab() === 'usage'" [attr.data-on]="activeTab() === 'usage' ? '1' : null" data-tab="usage">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18.5 5.5l-13 13" />
            <circle cx="7" cy="7" r="2.5" />
            <circle cx="17" cy="17" r="2.5" />
          </svg>
          usage
        </a>

        <a routerLink="/perf" [class.active]="activeTab() === 'perf'" [attr.data-on]="activeTab() === 'perf' ? '1' : null" data-tab="perf" [class.off]="!estate.grading()">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 4v16h16" />
            <path d="M7.5 15l3.5-4 3 2.5 5-6" />
          </svg>
          performance
        </a>

        <a routerLink="/cost" [class.active]="activeTab() === 'cost'" [attr.data-on]="activeTab() === 'cost' ? '1' : null" data-tab="cost">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2.5" y="4.5" width="19" height="10" rx="1.5" />
            <circle cx="12" cy="9.5" r="2.2" />
            <path d="M4.5 17.5h15M6.5 20.5h11" />
          </svg>
          cost
        </a>

        <div class="navfoot">
          <span class="nf-conn" [attr.data-state]="sse.state()">{{ sse.state() }}</span>
          <span class="nf-seen">{{ lastSeenText() }}</span>
        </div>
      </nav>
    </div>
  `,
})
export class ShellComponent implements OnInit {
  readonly estate = inject(EstateState);
  readonly analytics = inject(AnalyticsState);
  readonly sse = inject(SseService);
  readonly layout = inject(LayoutService);
  private readonly tokens = inject(TokenService);
  private readonly router = inject(Router);
  private readonly currentUrl = signal<string>('/');

  readonly brandImgUrl = this.tokens.withToken('/swarm-textured.png');
  readonly navMarkUrl = this.tokens.withToken('/swarm-nav.svg');

  readonly trophyMetals = (['gold', 'silver', 'bronze'] as const).map((name) => {
    const c = TROPHY_METALS[name];
    return {
      name,
      c,
      metalStops: [0, 0.18, 0.35, 0.58, 0.78, 1].map((offset, i) => ({ offset, color: c.metal[i] })),
      faceStops: [0, 0.35, 1].map((offset, i) => ({ offset, color: c.face[i] })),
    };
  });

  constructor() {
    effect(() => {
      const desktop = this.layout.isDesktop();
      const path = this.currentUrl().split('?')[0] || '/';
      if (!desktop && path === '/overview') {
        void this.router.navigateByUrl('/', { replaceUrl: true });
      } else if (desktop && path === '/') {
        void this.router.navigateByUrl('/overview', { replaceUrl: true });
      }
    });
  }

  readonly activeTab = computed<NavTab>(() => {
    const clean = this.currentUrl().split('?')[0] || '/';
    if (clean.startsWith('/overview')) return 'overview';
    if (clean.startsWith('/usage')) return 'usage';
    if (clean.startsWith('/perf')) return 'perf';
    if (clean.startsWith('/cost')) return 'cost';
    return 'runs';
  });

  readonly lastSeenText = computed(() => {
    const at = this.estate.lastListAt();
    return at ? `refreshed ${agoText(at, this.estate.nowMs())}` : '';
  });

  readonly crumbs = computed<Crumb[]>(() => {
    const url = this.currentUrl().split('?')[0];
    const parts = url.split('/').filter(Boolean);
    if (parts[0] === 'run' && parts.length >= 3) {
      const p = safeDecode(parts[1]);
      const n = safeDecode(parts[2]);
      if (parts.length === 3) {
        return [{ label: 'swarm', link: ['/runs'] }, { label: n }];
      }
      const sub = parts[3];
      const here =
        (sub === 'leaf' || sub === 'node') && parts[4]
          ? safeDecode(parts[4])
          : sub;
      return [
        { label: 'swarm', link: ['/runs'] },
        { label: n, link: ['/run', p, n] },
        { label: here },
      ];
    }
    if (parts[0] === 'perf' && parts.length >= 2) {
      const here =
        (parts[1] === 'model' || parts[1] === 'aspect') && parts[2]
          ? safeDecode(parts[2])
          : safeDecode(parts[1]);
      return [{ label: 'performance', link: ['/perf'] }, { label: here }];
    }
    return [];
  });

  readonly headerSub = computed(() => {
    const view = this.estate.activeView();
    if (view.name === 'overview') return '\u00A0';
    if (view.name === 'runs') {
      const p = this.estate.projectGroups().length;
      const t = this.estate.totalRunCount();
      if (p === 0 && t === 0) return '';
      return `${p} project${p === 1 ? '' : 's'} · ${t} run${t === 1 ? '' : 's'}`;
    }
    if (view.name === 'usage') {
      const n = this.analytics.usage()?.usages?.length ?? 0;
      return n > 0 ? `${n} provider${n === 1 ? '' : 's'} · allowance remaining` : 'allowance remaining';
    }
    if (view.name === 'perf') {
      if (!this.estate.grading() || this.analytics.perf()?.grading === false) return 'grading off';
      const perf = this.analytics.perf();
      if (!perf) return '';
      const leaves = perf.lines ?? (perf.overall ?? []).reduce((a, r) => a + r.n, 0);
      const models = (perf.overall ?? []).filter((r) => !r.superseded && !r.supersededBy).length;
      return `${leaves} graded leaves · ${models} model${models === 1 ? '' : 's'}`;
    }
    if (view.name === 'cost') return 'Relative cost within each provider';
    return '';
  });

  readonly pageTitle = computed(() => {
    const url = this.currentUrl().split('?')[0];
    const parts = url.split('/').filter(Boolean);
    if (parts[0] === 'run' && parts.length >= 3) {
      const sub = parts[3];
      if ((sub === 'leaf' || sub === 'node') && parts[4]) return safeDecode(parts[4]);
      if (sub === 'digest' || sub === 'report') return sub;
      return safeDecode(parts[2]);
    }
    if (parts[0] === 'perf') {
      if ((parts[1] === 'model' || parts[1] === 'aspect') && parts[2]) {
        return safeDecode(parts[2]);
      }
      if (parts[1] === 'coverage' || parts[1] === 'reliability' || parts[1] === 'leaders') {
        return parts[1];
      }
      return 'performance';
    }
    const view = this.estate.activeView();
    switch (view.name) {
      case 'overview': return 'overview';
      case 'runs': return 'swarm';
      case 'usage': return 'usage';
      case 'cost': return 'cost';
      default: return 'swarm';
    }
  });

  ngOnInit(): void {
    this.estate.start();
    this.syncActiveView(this.router.url);
    this.router.events
      .pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd))
      .subscribe((e) => this.syncActiveView(e.urlAfterRedirects));
  }

  private syncActiveView(url: string): void {
    this.currentUrl.set(url);
    const clean = url.split('?')[0] || '/';
    if (clean.startsWith('/overview')) {
      this.estate.setActiveView({ name: 'overview', run: null });
    } else if (clean.startsWith('/run/')) {
      const parts = clean.split('/').filter(Boolean);
      const runName = parts[2] ? safeDecode(parts[2]) : null;
      const sub = parts[3];
      const name = sub === 'leaf' || sub === 'node' || sub === 'digest' || sub === 'report' ? sub : 'run';
      this.estate.setActiveView({ name, run: runName });
    } else if (clean.startsWith('/usage')) {
      this.estate.setActiveView({ name: 'usage', run: null });
    } else if (clean.startsWith('/perf')) {
      this.estate.setActiveView({ name: 'perf', run: null });
    } else if (clean.startsWith('/cost')) {
      this.estate.setActiveView({ name: 'cost', run: null });
    } else {
      this.estate.setActiveView({ name: 'runs', run: null });
    }
  }
}
