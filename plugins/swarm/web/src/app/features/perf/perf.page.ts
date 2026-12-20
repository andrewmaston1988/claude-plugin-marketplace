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
  template: `
    @if (!modelParam()) {
      <swarm-seg-switcher [options]="tabs" [activeIndex]="activeTabIndex()" />
    }

    @if (!estate.grading() || analytics.perf()?.grading === false) {
      <div class="note">
        Grading is turned off — enable grading in swarm config to populate performance rankings.
      </div>
    } @else if (analytics.perfLoading() && !analytics.perf()) {
      <div class="skeleton">
        <div class="sk hero"></div>
        <div class="sk"></div>
      </div>
    } @else if (analytics.perfError()) {
      <div class="note">Could not load performance: <code>{{ analytics.perfError() }}</code></div>
    } @else if (analytics.perf(); as p) {
      @if (modelParam(); as modelName) {
        @if (modelView(); as mv) {
          <swarm-model-detail
            [mv]="mv"
            [domains]="p.domains ?? []"
            [domain]="domain()"
            [coverage]="coverage()"
            (domainChange)="setDomain($event)"
            (selectAspect)="openAspect($event)"
            (selectModel)="openModel($event)"
          />
        } @else {
          <div class="empty">No graded data for model <code>{{ modelName }}</code>.</div>
        }
      } @else if (aspectParam(); as aspectName) {
        <div class="selrow">
          <select class="sel" [value]="aspectName" (change)="onAspectChange($event)">
            <option value="">overall</option>
            @for (a of p.aspects; track a) { <option [value]="a">{{ a }}</option> }
          </select>
          <swarm-domain-select [domains]="p.domains ?? []" [value]="domain()" (valueChange)="setDomain($event)" />
          <label class="chk">
            <input type="checkbox" [checked]="isCompact('rank')" (change)="toggleCompact('rank')" />
            compact
          </label>
        </div>
        @if (rankedAspectCells().length === 0) {
          <div class="empty">No graded leaves for <code>{{ aspectName }}</code> yet.</div>
        } @else {
          <div class="rlist" [class.compact]="isCompact('rank')">
            @for (item of rankedAspectCells(); track item.row.model) {
              <div class="card crow" [class]="podiumClass(item.place)" [class.sup]="item.superseded" (click)="openModel(item.row.model)">
                <div class="top">
                  <span class="who">
                    <swarm-trophy-badge [position]="item.pos" [place]="item.place" />
                    <span class="nm">{{ item.row.model }}</span>
                  </span>
                  <span class="val" [class.none]="item.row.weighted == null">{{ fmtScore(item.row.weighted) }}</span>
                </div>
                <div class="cbar" [class.thin]="item.row.provisional">
                  <span [style.width.%]="scorePct(item.row.weighted)"></span>
                </div>
                <div class="sub">
                  {{ cellSub(item.row).lead }}
                  @for (tag of cellSub(item.row).tags; track tag) { <span class="tag"> · {{ tag }}</span> }
                </div>
              </div>
            }
          </div>
          <div class="foot">Scores are shrunk toward the aspect mean (prior weight {{ p.priorWeight ?? 5 }}).</div>
        }
      } @else if (tab() === 'coverage') {
        @if ((p.domains?.length ?? 0) > 0) {
          <div class="selrow">
            <swarm-domain-select [domains]="p.domains!" [value]="domain()" (valueChange)="setDomain($event)" />
          </div>
        }
        @if (!coverage()?.models?.length) {
          <div class="empty">No graded leaves yet — nothing to cover.</div>
        } @else {
          <div style="margin-top: 12px">
            <swarm-coverage-view
              [aspects]="coverage()!.aspects"
              [models]="coverage()!.models"
              [cells]="coverage()!.cells"
              (selectAspect)="openAspect($event)"
              (selectModel)="openModel($event)"
            />
          </div>
        }
      } @else if (tab() === 'reliability') {
        @if ((p.domains?.length ?? 0) > 0) {
          <div class="selrow">
            <swarm-domain-select [domains]="p.domains!" [value]="domain()" (valueChange)="setDomain($event)" />
          </div>
        }
        @if (!reliability().length) {
          <div class="empty">No graded leaves yet.</div>
        } @else {
          <div class="chips">
            @for (o of outcomeOrder; track o) {
              <span class="chip"><i class="dot" [style.background]="outcomeColor[o]"></i>{{ o }}</span>
            }
          </div>
          <ul class="rank" style="margin-top: 8px">
            @for (m of reliability(); track m.model) {
              <li class="row tap" (click)="openModel(m.model)">
                <div class="rail" style="width: 16px"></div>
                <div class="body">
                  <div class="head">
                    <span class="name">{{ m.model }}</span>
                    <span class="val">{{ m.total }}</span>
                  </div>
                  <div class="bar">
                    @for (o of outcomeOrder; track o) {
                      @if (outcomeVal(m, o) > 0) {
                        <span [style.flex]="outcomeVal(m, o)" [style.background]="outcomeColor[o]"></span>
                      }
                    }
                  </div>
                </div>
              </li>
            }
          </ul>
        }
      } @else if (tab() === 'leaders') {
        <div class="selrow">
          <swarm-domain-select [domains]="p.domains ?? []" [value]="domain()" (valueChange)="setDomain($event)" />
          <label class="chk" style="margin-left: auto">
            <input type="checkbox" [checked]="isCompact('leaders')" (change)="toggleCompact('leaders')" />
            compact
          </label>
        </div>
        @if (!leaders().length) {
          <div class="empty">No graded leaves yet.</div>
        } @else {
          @for (grp of leaders(); track grp.aspect) {
            <div class="section" [class.dim]="grp.top.length === 0">
              <span>{{ grp.aspect }}</span>
              <span class="line"></span>
            </div>
            @if (grp.top.length === 0) {
              <div class="empty">n=0 — nothing graded on {{ grp.aspect }} yet.</div>
            } @else {
              <div class="rlist" [class.compact]="isCompact('leaders')">
                @for (t of grp.top; track t.model; let i = $index) {
                  <div class="card crow" [class]="podiumClass(i + 1)" (click)="openModel(t.model)">
                    <div class="top">
                      <span class="who">
                        <swarm-trophy-badge [position]="i + 1" [place]="i + 1" />
                        <span class="nm">{{ t.model }}</span>
                      </span>
                      <span class="val">{{ fmtScore(t.weighted) }}</span>
                    </div>
                    <div class="cbar" [class.thin]="t.provisional">
                      <span [style.width.%]="scorePct(t.weighted)"></span>
                    </div>
                    <div class="sub">n={{ t.n }} @if (t.provisional) { <span class="tag"> · provisional n&lt;5</span> }</div>
                  </div>
                }
              </div>
            }
          }
        }
      } @else {
        <div class="selrow">
          <select class="sel" value="" (change)="onAspectChange($event)">
            <option value="">overall</option>
            @for (a of p.aspects; track a) { <option [value]="a">{{ a }}</option> }
          </select>
          <swarm-domain-select [domains]="p.domains ?? []" [value]="domain()" (valueChange)="setDomain($event)" />
          <label class="chk">
            <input type="checkbox" [checked]="isCompact('rank')" (change)="toggleCompact('rank')" />
            compact
          </label>
        </div>
        @if (rankedOverall().length === 0) {
          <div class="empty">No graded models yet.</div>
        } @else {
          <div class="rlist" [class.compact]="isCompact('rank')">
            @for (item of rankedOverall(); track item.row.model) {
              <div class="card crow" [class]="podiumClass(item.place)" [class.sup]="item.superseded" (click)="openModel(item.row.model)">
                <div class="top">
                  <span class="who">
                    <swarm-trophy-badge [position]="item.pos" [place]="item.place" />
                    <span class="nm">{{ item.row.model }}</span>
                  </span>
                  <span class="val" [class.none]="item.row.combined == null">{{ fmtScore(item.row.combined) }}</span>
                </div>
                <div class="cbar" [class.thin]="item.row.provisional">
                  <span [style.width.%]="scorePct(item.row.combined)"></span>
                </div>
                <div class="sub">
                  {{ overallSub(item.row).lead }}
                  @for (tag of overallSub(item.row).tags; track tag) { <span class="tag"> · {{ tag }}</span> }
                </div>
              </div>
            }
          </div>
          @if (hasSupersededOverall()) {
            <div class="row tap more" (click)="showSuperseded.set(!showSuperseded())">
              <span class="rail" aria-hidden="true"></span>
              <div class="body">
                <span class="name" style="color: var(--accent); font-size: 13px">{{ showSuperseded() ? 'Hide superseded' : 'Show superseded' }} ›</span>
              </div>
            </div>
          }
        }
      }
    }
  `,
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
        this.tab.set((d['tab'] as 'rank' | 'coverage' | 'reliability' | 'leaders') ?? 'rank');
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
