import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { CostSection, CostSectionRow } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { fmtMult, fmtScore } from '../../core/live/live-math';
import { pollEvery } from '../../core/live/poll';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { CoinStackComponent } from '../../ui/coin-stack.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { scorePct } from '../perf/perf-helpers';

const COST_LO = Math.log10(0.5);
const COST_HI = Math.log10(20);

@Component({
  selector: 'swarm-cost-page',
  standalone: true,
  imports: [SegSwitcherComponent, CoinStackComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './cost.page.html',
})
export class CostPage implements OnInit, OnDestroy {
  readonly analytics = inject(AnalyticsState);
  readonly estate = inject(EstateState);
  readonly layout = inject(LayoutService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly subs = new Subscription();

  private readonly statsPoll$ = pollEvery(this.estate.statsPollMs);

  readonly fmtMult = fmtMult;
  readonly fmtScore = fmtScore;
  readonly scorePct = scorePct;
  readonly selectedProvider = signal<string>('');

  readonly gradingEnabled = computed(() =>
    this.estate.grading() && this.analytics.cost()?.grading !== false,
  );

  readonly sections = computed<CostSection[]>(() => this.analytics.cost()?.sections ?? []);

  readonly providerOptions = computed<SegOption[]>(() =>
    this.sections().map((s) => ({ label: s.provider, value: s.provider, provider: s.provider })),
  );

  readonly activeIndex = computed(() => {
    const sel = this.selectedProvider();
    const idx = this.sections().findIndex((s) => s.provider === sel);
    return idx >= 0 ? idx : 0;
  });

  readonly visibleSections = computed(() => {
    const list = this.sections();
    if (this.layout.isDesktop() || list.length <= 1) return list;
    return [list[this.activeIndex()]];
  });

  ngOnInit(): void {
    this.analytics.loadCost();
    this.analytics.loadPerf();
    this.subs.add(
      this.route.paramMap.subscribe((params) => {
        const prov = params.get('provider');
        if (prov) this.selectedProvider.set(prov);
      }),
    );
    this.subs.add(
      this.statsPoll$.subscribe(() => {
        this.analytics.loadCost(true);
        this.analytics.loadPerf(undefined, undefined, true);
      }),
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
  }

  selectProvider(provider: string): void {
    this.selectedProvider.set(provider);
    void this.router.navigate(['/cost', provider], { replaceUrl: true });
  }

  costBarPct(m: number): number {
    return Math.max(2, Math.min(100, ((Math.log10(Math.max(0.1, m)) - COST_LO) / (COST_HI - COST_LO)) * 100));
  }

  isThinBar(row: CostSectionRow): boolean {
    return row.provisional || (row.measuredRequests != null && row.measuredRequests < 5);
  }

  rowSub(row: CostSectionRow): string {
    if (row.unmeasured) return 'unmeasured — no price or banked history';
    const parts: string[] = [];
    if (row.weighted != null) parts.push(`score ${fmtScore(row.weighted)} · n=${row.n}`);
    else if (row.value != null) parts.push(`rate ${row.value} · ungraded`);
    if (row.measuredRequests != null) parts.push(`${row.measuredRequests} reqs`);
    if (row.evidence) parts.push(row.evidence);
    return parts.join(' · ');
  }

  openModel(model: string): void {
    void this.router.navigate(['/perf/model', model]);
  }
}
