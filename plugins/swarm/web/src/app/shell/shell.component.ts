import { ChangeDetectionStrategy, Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { TokenService } from '../core/auth/token.service';
import { LayoutService } from '../core/layout/layout.service';
import { agoText } from '../core/live/live-math';
import { SseService } from '../core/live/sse.service';
import { AnalyticsState } from '../state/analytics.state';
import { EstateState } from '../state/estate.state';
import { ThemeService } from '../core/layout/theme.service';
import { ArtDefsComponent } from './art-defs.component';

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
  imports: [RouterOutlet, RouterLink, ArtDefsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './shell.component.html',
  styleUrl: './shell.component.scss',
})
export class ShellComponent implements OnInit {
  readonly estate = inject(EstateState);
  readonly analytics = inject(AnalyticsState);
  readonly sse = inject(SseService);
  readonly layout = inject(LayoutService);
  readonly theme = inject(ThemeService);
  private readonly tokens = inject(TokenService);
  private readonly router = inject(Router);
  /** Empty until the first navigation ends, so a direct link is not mistaken for the home page. */
  private readonly currentUrl = signal<string>('');

  readonly brandImgUrl = this.tokens.withToken('/swarm-textured.png');
  readonly tabs: { id: NavTab; label: string; link: string; icon: string }[] = [
    { id: 'overview', label: 'Overview', link: '/overview', icon: 'M3 11l9-7 9 7v9h-6v-6H9v6H3z' },
    { id: 'runs', label: 'Runs', link: '/runs', icon: 'M4 5h10M4 12h16M8 19h12' },
    { id: 'perf', label: 'Models', link: '/perf', icon: 'M5 20V10M12 20V4M19 20v-7' },
    { id: 'cost', label: 'Cost', link: '/cost', icon: 'M4 7c0-4 16-4 16 0s-16 4-16 0v10c0 4 16 4 16 0V7M4 12c0 4 16 4 16 0' },
    { id: 'usage', label: 'Allowance', link: '/usage', icon: 'M4 17a8 8 0 1116 0M12 17l4-6' },
  ];

  constructor() {
    effect(() => {
      const desktop = this.layout.isDesktop();
      const path = this.currentUrl().split('?')[0];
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
        return [{ label: 'Runs', link: ['/runs'] }, { label: n }];
      }
      const sub = parts[3];
      const here =
        (sub === 'leaf' || sub === 'node') && parts[4]
          ? safeDecode(parts[4])
          : sub;
      return [
        { label: 'Runs', link: ['/runs'] },
        { label: n, link: ['/run', p, n] },
        { label: here },
      ];
    }
    if (parts[0] === 'perf' && parts.length >= 2) {
      const here =
        (parts[1] === 'model' || parts[1] === 'aspect') && parts[2]
          ? safeDecode(parts[2])
          : safeDecode(parts[1]);
      return [{ label: 'Models', link: ['/perf'] }, { label: here }];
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

  /** Null on the screens that carry their own heading. */
  readonly heading = computed(() => {
    const url = this.currentUrl().split('?')[0];
    const parts = url.split('/').filter(Boolean);
    if (parts[0] === 'run' && parts.length >= 3 && parts[3] !== 'digest' && parts[3] !== 'report') return null;
    if (parts[0] === 'run' && parts.length >= 3) {
      const sub = parts[3];
      if (sub === 'digest') return 'Digest';
      if (sub === 'report') return 'Report';
    }
    if (parts[0] === 'perf') {
      if ((parts[1] === 'model' || parts[1] === 'aspect') && parts[2]) {
        return safeDecode(parts[2]);
      }
      if (parts[1] === 'coverage' || parts[1] === 'reliability' || parts[1] === 'leaders') {
        return parts[1];
      }
      return 'Models';
    }
    const view = this.estate.activeView();
    switch (view.name) {
      case 'overview': return 'Overview';
      case 'runs': return 'Runs';
      case 'usage': return 'Allowance';
      case 'cost': return 'Cost';
      default: return 'swarm';
    }
  });

  ngOnInit(): void {
    this.estate.start();
    if (this.router.navigated) this.syncActiveView(this.router.url);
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
