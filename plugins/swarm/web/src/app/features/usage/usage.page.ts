import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { LOW, WARN, exhaustedLimitForTab, formatReset, pickLimit } from '../../core/allowance';
import { UsageEntry } from '../../core/api/models';
import { PROVIDER_KEY } from '../../core/live/live-math';
import { pollEvery } from '../../core/live/poll';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { ProviderLogoComponent, hasProviderLogo } from '../../ui/provider-logo.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';

const WINDOW_OPTIONS: readonly SegOption[] = [
  { label: 'Week', value: 'week' },
  { label: 'Session', value: 'session' },
];

interface ProviderUsageCard {
  provider: string;
  key: string;
  logo: string | null;
  left: number | null;
  tone: '' | 'ok' | 'warn' | 'bad';
  staleLabel: string | null;
  note: string | null;
  unreadReason: string | null;
  refreshing: boolean;
}

function staleLabelFor(u: UsageEntry): string | null {
  if (u.provenance !== 'stale' && u.state !== 'stale') return null;
  const ref = u.asOf ? Date.parse(u.asOf) : u.fetchedAt ?? NaN;
  const m = Math.round((Date.now() - ref) / 60_000);
  if (!Number.isFinite(m) || m < 0) return 'stale';
  return `stale · ${m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`}`;
}

@Component({
  selector: 'swarm-usage-page',
  standalone: true,
  imports: [SegSwitcherComponent, ProviderLogoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './usage.page.html',
})
export class UsagePage implements OnInit, OnDestroy {
  readonly analytics = inject(AnalyticsState);
  private readonly estate = inject(EstateState);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly subs = new Subscription();

  private readonly usagePoll$ = pollEvery(this.estate.usagePollMs);

  readonly windowOptions = WINDOW_OPTIONS;
  readonly window = signal<'week' | 'session'>('week');

  readonly cards = computed<ProviderUsageCard[]>(() => {
    const data = this.analytics.usage();
    if (!data) return [];
    const refreshing = this.analytics.refreshingProviders();
    const week = this.window() === 'week';
    const seen = new Set<string>();
    const out: ProviderUsageCard[] = [];

    for (const u of data.usages ?? []) {
      const key = PROVIDER_KEY(u.provider);
      if (seen.has(key)) continue;
      seen.add(key);
      const logo = hasProviderLogo(key) ? `/logos/${key}.svg` : null;

      let left: number | null = null;
      let note: string | null = null;

      const exhaustedLim = exhaustedLimitForTab(u, week);
      const lim = pickLimit(u, week);
      if (exhaustedLim) {
        left = 0;
        note = formatReset(exhaustedLim.resetsAt ?? lim?.resetsAt);
      } else if (lim) {
        left = Math.max(0, Math.min(100, Math.round(100 - lim.percent)));
        note = formatReset(lim.resetsAt);
      }

      const tone: '' | 'ok' | 'warn' | 'bad' =
        left === null ? '' : left <= LOW ? 'bad' : left <= WARN ? 'warn' : 'ok';
      const kinds = [...new Set((u.limits ?? []).map((l) => l.kind).filter(Boolean))];
      const why =
        u.reason ||
        (kinds.length ? `reports ${kinds.join(', ')} — no ${week ? 'weekly' : 'session'} window` : 'no reading');
      const unreadReason = `${u.state === 'unknown' ? 'unknown' : 'not read'} — ${why}${u.refresh ? ` · ${u.refresh.trim()}` : ''}`;

      out.push({
        provider: u.provider,
        key,
        logo,
        left,
        tone,
        staleLabel: staleLabelFor(u),
        note,
        unreadReason,
        refreshing: refreshing.has(u.provider),
      });
    }

    for (const [provider, err] of Object.entries(data.errors ?? {})) {
      const key = PROVIDER_KEY(provider);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        provider,
        key,
        logo: hasProviderLogo(key) ? `/logos/${key}.svg` : null,
        left: null,
        tone: '',
        staleLabel: null,
        note: null,
        unreadReason: `not read — ${err}`,
        refreshing: refreshing.has(provider),
      });
    }

    return out.sort((a, b) => a.provider.localeCompare(b.provider));
  });

  readonly hero = computed(() => {
    const measured = this.cards().filter((c) => c.left !== null);
    if (!measured.length) return null;
    return measured.reduce((best, cur) => ((cur.left ?? -1) > (best.left ?? -1) ? cur : best));
  });

  readonly heroNote = computed(() => {
    const h = this.hero();
    if (!h || h.left === null) return '';
    if (h.left <= LOW) return 'Every provider is low — throttle before the next big run.';
    if (h.left <= WARN) return 'Enough for a medium run, not a full swarm.';
    const unread = this.cards().filter((c) => c.left === null).map((c) => c.provider);
    return unread.length ? `Room for a full swarm — ${unread.join(', ')} not read.` : 'Room for a full swarm.';
  });

  ngOnInit(): void {
    this.analytics.loadUsage();
    this.subs.add(
      this.route.paramMap.subscribe((params) => {
        const w = params.get('window');
        if (w === 'session' || w === 'week') this.window.set(w);
      }),
    );
    this.subs.add(
      this.usagePoll$.subscribe(() => {
        this.analytics.loadUsage(true);
      }),
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
  }

  setWindow(val: string): void {
    const next = val === 'session' ? 'session' : 'week';
    this.window.set(next);
    void this.router.navigate(['/usage', next], { replaceUrl: true });
  }
}
