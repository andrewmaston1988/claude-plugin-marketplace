import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { UsageEntry, UsageLimit } from '../../core/api/models';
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
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const LOW = 20;
const WARN = 40;
const SPAN: Record<string, number> = { m: 1, h: 60, d: 1440 };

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

export function spanMins(w: string | null | undefined): number | null {
  const m = /^(\d+)([mhd])$/.exec(w ?? '');
  return m ? Number(m[1]) * SPAN[m[2]] : null;
}

export function spanOf(l: UsageLimit): number | null {
  const k = l.kind ?? '';
  if (k === 'session') return 0;
  if (k === 'weekly' || k.startsWith('weekly_')) return 1440;
  return spanMins(l.window);
}

function accountLimits(limits: readonly UsageLimit[]): UsageLimit[] {
  const unscoped = limits.filter((l) => !l.scope);
  return unscoped.length ? unscoped : [...limits];
}

export function pickLimit(u: UsageEntry, week: boolean): UsageLimit | null {
  const limits = accountLimits(u.limits ?? []);
  if (!limits.length) return null;
  const fits = (l: UsageLimit): boolean => {
    const k = l.kind ?? '';
    if (k === 'session') return !week;
    if (k === 'weekly' || k.startsWith('weekly_')) return week;
    const span = spanMins(l.window);
    return span != null && (span >= 1440) === week;
  };
  const worst = (ls: UsageLimit[]): UsageLimit | null =>
    [...ls].sort((a, b) => b.percent - a.percent)[0] ?? null;
  const onlyLong = limits.every((l) => (spanOf(l) ?? 0) >= 1440);
  return worst(limits.filter(fits)) ?? (!week && onlyLong ? worst(limits) : null);
}

export function exhaustedLimitForTab(u: UsageEntry, week: boolean): UsageLimit | null {
  if (u.state !== 'exhausted') return null;
  const tabSpan = week ? 1440 : 0;
  const limits = accountLimits(u.limits ?? []);
  const spent = limits.filter((l) => l.percent >= 100);
  const candidates = spent.length ? spent : limits;
  const reaching = candidates.filter((l) => (spanOf(l) ?? 0) >= tabSpan);
  if (!reaching.length) return null;
  return reaching[reaching.length - 1];
}

export function formatReset(iso: string | null | undefined, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const diffDays = (ms - nowMs) / 86_400_000;
  if (diffDays >= 6) {
    return `resets ${d.getDate()}/${d.getMonth() + 1}`;
  }
  return `resets ${DAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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
  template: `
    <swarm-seg-switcher
      [options]="windowOptions"
      [activeIndex]="window() === 'week' ? 0 : 1"
      (select)="setWindow($event)"
    />

    @if (analytics.usageLoading() && !analytics.usage()) {
      <div class="skeleton">
        <div class="sk hero"></div>
        <div class="sk"></div>
      </div>
    } @else if (analytics.usageError()) {
      <div class="note">Could not load usage: <code>{{ analytics.usageError() }}</code></div>
    } @else if (cards().length === 0) {
      <div class="empty">no provider answered — run <code>swarm usage</code> to read them once.</div>
    } @else {
      @if (hero(); as h) {
        <div class="uhero" [class]="h.tone">
          <div class="lbl">
            MOST LEFT THIS {{ window() === 'week' ? 'WEEK' : 'SESSION' }} ·
            <swarm-provider-logo [provider]="h.provider" />
            {{ h.provider.toUpperCase() }}
          </div>
          <div class="fig">
            <b>{{ h.left }}%</b>
            <span>left</span>
          </div>
          <div class="ubar">
            <span [class]="h.tone" [style.width.%]="h.left"></span>
          </div>
          <div class="sub">{{ heroNote() }}</div>
        </div>
      }

      <div class="section dim">
        <span>providers</span>
        <span class="line"></span>
      </div>

      @for (c of cards(); track c.provider) {
        <div class="card upc" [class.unread]="c.left === null" [class.refreshing]="c.refreshing" [class]="c.tone">
          <div class="top">
            <span class="nm">
              <swarm-provider-logo [provider]="c.provider" />
              {{ c.provider }}
              @if (c.refreshing) {
                <span class="uspinner" role="status" aria-label="Refreshing"></span>
              }
              @if (c.staleLabel) { <span class="chip warn stale">{{ c.staleLabel }}</span> }
            </span>
            @if (c.left !== null) {
              <span class="val" [class]="c.tone">{{ c.left }}%</span>
            }
          </div>
          @if (c.left !== null) {
            <div class="ubar">
              <span [class]="c.tone" [style.width.%]="c.left"></span>
            </div>
            @if (c.note) { <div class="sub">{{ c.note }}</div> }
          } @else {
            <div class="sub">{{ c.unreadReason }}</div>
          }
        </div>
      }
    }
  `,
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
