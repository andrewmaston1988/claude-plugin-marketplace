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
  templateUrl: './shell.component.html',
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
