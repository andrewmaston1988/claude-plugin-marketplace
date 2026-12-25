import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { TokenService } from '../core/auth/token.service';
import { agoText } from '../core/format';
import { SseService } from '../core/live/sse.service';
import { EstateState } from '../state/estate.state';
import { ThemeService } from '../core/layout/theme.service';
import { ScreenData } from '../app.routes';
import { ArtDefsComponent } from './art-defs.component';

@Component({
  selector: 'swarm-shell',
  imports: [RouterOutlet, RouterLink, ArtDefsComponent],
  templateUrl: './shell.component.html',
  styleUrl: './shell.component.scss',
})
export class ShellComponent implements OnInit {
  readonly estate = inject(EstateState);
  readonly sse = inject(SseService);
  readonly theme = inject(ThemeService);
  private readonly tokens = inject(TokenService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly brandImgUrl = this.tokens.withToken('/swarm-textured.png');
  readonly tabs: { id: ScreenData['tab']; label: string; link: string; icon: string }[] = [
    { id: 'overview', label: 'Overview', link: '/overview', icon: 'M3 11l9-7 9 7v9h-6v-6H9v6H3z' },
    { id: 'runs', label: 'Runs', link: '/runs', icon: 'M4 5h10M4 12h16M8 19h12' },
    { id: 'perf', label: 'Models', link: '/perf', icon: 'M5 20V10M12 20V4M19 20v-7' },
    { id: 'cost', label: 'Cost', link: '/cost', icon: 'M4 7c0-4 16-4 16 0s-16 4-16 0v10c0 4 16 4 16 0V7M4 12c0 4 16 4 16 0' },
    { id: 'usage', label: 'Allowance', link: '/usage', icon: 'M4 17a8 8 0 1116 0M12 17l4-6' },
  ];

  /** Which screen is open, as its route says. Null until the first navigation ends. */
  private readonly screen = signal<ScreenData | null>(null);
  readonly activeTab = computed(() => this.screen()?.tab ?? null);

  readonly lastSeenText = computed(() => {
    const at = this.estate.lastListAt();
    return at ? `refreshed ${agoText(at, this.estate.nowMs())}` : '';
  });

  ngOnInit(): void {
    this.estate.start();
    if (this.router.navigated) this.syncScreen();
    this.router.events
      .pipe(filter((e) => e instanceof NavigationEnd), takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.syncScreen());
  }

  /** The event only says when; what is open is in the router's state. */
  private syncScreen(): void {
    let route = this.router.routerState.snapshot.root;
    while (route.firstChild) route = route.firstChild;
    const { tab, screen } = route.data as Partial<ScreenData>;
    if (!tab || !screen) return;
    this.screen.set({ tab, screen });
    this.estate.setActiveView({ name: screen, run: route.paramMap.get('name') });
  }
}
