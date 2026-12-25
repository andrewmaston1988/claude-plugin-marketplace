import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { LayoutService } from '../../core/layout/layout.service';
import { baseModel, fmtScore } from '../../core/live/live-math';
import { pollEvery } from '../../core/live/poll';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { DomainSelectComponent } from '../../ui/domain-select.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { TrophyBadgeComponent } from '../../ui/trophy-badge.component';
import { CoverageViewComponent } from './coverage-view.component';
import { ModelDetailComponent, ModelDetailView } from './model-detail.component';
import {
  CompactScreen,
  OUTCOME_COLOR,
  OUTCOME_ORDER,
  formatCellSub,
  formatOverallSub,
  outcomeVal,
  ragColorForRank,
  rankWithSuperseded,
  readPerfCompact,
  scorePct,
  writePerfCompact,
} from './perf-helpers';

const PERF_TABS: readonly SegOption[] = [
  { label: 'rank', value: 'rank', link: ['/perf'] },
  { label: 'coverage', value: 'coverage', link: ['/perf/coverage'] },
  { label: 'reliability', value: 'reliability', link: ['/perf/reliability'] },
  { label: 'leaders', value: 'leaders', link: ['/perf/leaders'] },
];

@Component({
  selector: 'swarm-perf-page',
  standalone: true,
  imports: [
    SegSwitcherComponent,
    TrophyBadgeComponent,
    CoverageViewComponent,
    DomainSelectComponent,
    ModelDetailComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './perf.page.html',
})
export class PerfPage implements OnInit, OnDestroy {
  readonly analytics = inject(AnalyticsState);
  readonly estate = inject(EstateState);
  readonly layout = inject(LayoutService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly subs = new Subscription();

  private readonly statsPoll$ = pollEvery(this.estate.statsPollMs);

  readonly tabs = PERF_TABS;
  readonly outcomeOrder = OUTCOME_ORDER;
  readonly outcomeColor = OUTCOME_COLOR;
  readonly fmtScore = fmtScore;
  readonly scorePct = scorePct;
  readonly outcomeVal = outcomeVal;
  readonly cellSub = formatCellSub;
  readonly overallSub = formatOverallSub;

  readonly tab = signal<'rank' | 'coverage' | 'reliability' | 'leaders'>('rank');
  readonly aspectParam = signal<string | null>(null);
  readonly modelParam = signal<string | null>(null);
  readonly domain = signal<string>('');
  readonly showSuperseded = signal<boolean>(false);
  readonly compactState = signal<Record<CompactScreen, boolean>>({
    rank: readPerfCompact('rank'),
    leaders: readPerfCompact('leaders'),
  });

  isCompact(screen: CompactScreen): boolean {
    return this.compactState()[screen];
  }

  toggleCompact(screen: CompactScreen): void {
    const nextVal = !this.compactState()[screen];
    this.compactState.set({ ...this.compactState(), [screen]: nextVal });
    writePerfCompact(screen, nextVal);
  }

  readonly hasSupersededOverall = computed(() =>
    (this.analytics.perf()?.overall ?? []).some((r) => !!(r.superseded || r.supersededBy)),
  );

  readonly rankedOverall = computed(() =>
    rankWithSuperseded(this.analytics.perf()?.overall ?? [], this.showSuperseded()),
  );

  readonly rankedAspectCells = computed(() => {
    const a = this.aspectParam();
    if (!a) return [];
    const cells = (this.analytics.perf()?.report ?? []).find((r) => r.aspect === a)?.cells ?? [];
    return rankWithSuperseded(cells, this.showSuperseded());
  });

  readonly activeTabIndex = computed(() =>
    Math.max(0, this.tabs.findIndex((t) => t.value === this.tab())),
  );

  readonly coverage = computed(() => this.analytics.perf()?.views?.coverage ?? null);
  readonly reliability = computed(() => this.analytics.perf()?.views?.reliability ?? []);
  readonly leaders = computed(() => this.analytics.perf()?.views?.leaders ?? []);

  private readonly costByModel = computed(() => {
    const p = this.analytics.perf();
    const sections = p?.views?.cost?.sections ?? this.analytics.cost()?.sections ?? [];
    const map = new Map<string, { coins: number | null; provider: string; multiplier: number | null; onFrontier: boolean; measuredRequests: number | null }>();
    for (const s of sections) {
      for (const r of s.rows) {
        const entry = {
          coins: r.coins,
          provider: s.provider,
          multiplier: r.multiplier,
          onFrontier: r.onFrontier,
          measuredRequests: r.measuredRequests,
        };
        if (!map.has(r.model)) map.set(r.model, entry);
        const stripped = baseModel(r.model);
        if (!map.has(stripped)) map.set(stripped, entry);
      }
    }
    return map;
  });

  readonly modelView = computed<ModelDetailView | null>(() => {
    const m = this.modelParam();
    const p = this.analytics.perf();
    if (!m || !p) return null;
    const activeOverall = (p.overall ?? []).filter((o) => !(o.superseded || o.supersededBy));
    const idx = activeOverall.findIndex((o) => o.model === m);
    const row = idx >= 0 ? activeOverall[idx] : (p.overall ?? []).find((o) => o.model === m) ?? null;
    const rank = p.rank?.position ?? (idx >= 0 ? idx + 1 : null);
    const ofCount = p.rank?.of ?? activeOverall.length;
    const rel = this.reliability().find((r) => r.model === m);
    const total = rel?.total ?? row?.n ?? 0;
    const completed = rel?.byOutcome['completed'] ?? 0;
    const aspects = (p.report ?? []).map((a) => {
      const cell = a.cells.find((c) => c.model === m);
      return { aspect: a.aspect, weighted: cell?.weighted ?? null, n: cell?.n ?? 0, provisional: !!cell?.provisional };
    });
    return {
      model: m,
      rank,
      rag: ragColorForRank(rank, ofCount),
      combined: row?.combined ?? null,
      providers: row?.providers ?? [],
      total,
      completedPct: total > 0 ? `${Math.round((completed / total) * 100)}%` : '—',
      cost: this.costFor(m),
      rel: rel ?? null,
      aspects,
    };
  });

  ngOnInit(): void {
    this.subs.add(
      this.route.data.subscribe((d) => {
        this.tab.set((d['part'] as 'rank' | 'coverage' | 'reliability' | 'leaders') ?? 'rank');
      }),
    );
    this.subs.add(
      this.route.paramMap.subscribe((params) => {
        const aspect = params.get('aspect');
        const model = params.get('model');
        this.aspectParam.set(aspect);
        this.modelParam.set(model);
        this.analytics.loadPerf(this.domain() || undefined, model || undefined);
      }),
    );
    this.subs.add(
      this.statsPoll$.subscribe(() => {
        this.analytics.loadPerf(this.domain() || undefined, this.modelParam() || undefined, true);
      }),
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
  }

  costFor(model: string) {
    return this.costByModel().get(model) ?? this.costByModel().get(baseModel(model)) ?? null;
  }

  podiumClass(place: number): string {
    if (place === 1) return 'p1';
    if (place === 2) return 'p2';
    if (place === 3) return 'p3';
    return '';
  }

  onAspectChange(ev: Event): void {
    const val = (ev.target as HTMLSelectElement).value;
    if (!val) void this.router.navigate(['/perf']);
    else void this.router.navigate(['/perf/aspect', val]);
  }

  setDomain(val: string): void {
    this.domain.set(val);
    this.analytics.loadPerf(val || undefined, this.modelParam() || undefined, true);
  }

  openModel(m: string): void {
    void this.router.navigate(['/perf/model', m]);
  }

  openAspect(a: string): void {
    void this.router.navigate(['/perf/aspect', a]);
  }
}
