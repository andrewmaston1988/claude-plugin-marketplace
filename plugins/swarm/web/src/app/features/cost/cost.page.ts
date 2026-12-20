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
  template: `
    @if (analytics.costLoading() && !analytics.cost()) {
      <div class="skeleton">
        <div class="sk hero"></div>
        <div class="sk"></div>
      </div>
    } @else if (analytics.costError()) {
      <div class="note">Could not load cost data: <code>{{ analytics.costError() }}</code></div>
    } @else if (sections().length === 0) {
      <div class="empty">no cost history yet — the derivation starts when a live usage fetch banks weekly segments.</div>
    } @else {
      @if (!layout.isDesktop() && sections().length > 1) {
        <swarm-seg-switcher
          [options]="providerOptions()"
          [activeIndex]="activeIndex()"
          [iconsOnly]="sections().length >= 4"
          (select)="selectProvider($event)"
        />
      }

      <div class="costgrid">
        @for (sec of visibleSections(); track sec.provider) {
          <div class="costcol">
            @if (sec.allUnmeasured) {
              <div class="card cfact">
                <div class="cl">
                  <span>{{ sec.provider }}</span>
                  <span>unmeasured</span>
                </div>
                <b>{{ sec.rows.length }} models</b>
                <div class="sub">No price or banked weekly history for this provider yet.</div>
              </div>
            } @else if (gradingEnabled()) {
              @if (sec.best; as best) {
                <div class="card chero" (click)="openModel(best.model)">
                  <div class="cl">
                    <span>best value</span>
                    <span>{{ sec.provider }}</span>
                  </div>
                  <div class="fig">{{ best.model }}</div>
                  <div class="claim">{{ best.claim }}</div>
                  <div class="vbar">
                    <span class="k">score</span>
                    <div class="bar q"><span [style.width.%]="best.scorePctOfLead ?? scorePct(best.weighted)"></span></div>
                    <b>{{ fmtScore(best.weighted) }}</b>
                  </div>
                  @if (best.multiplier != null) {
                    <div class="vbar">
                      <span class="k">cost</span>
                      <div class="bar c"><span [style.width.%]="costBarPct(best.multiplier)"></span></div>
                      <b>{{ fmtMult(best.multiplier) }}</b>
                    </div>
                  }
                </div>
              } @else {
                <div class="card chero none">
                  <div class="cl">
                    <span>best value</span>
                    <span>{{ sec.provider }}</span>
                  </div>
                  <div class="claim">{{ sec.hasGraded ? 'no clear best yet' : 'not graded yet' }}</div>
                </div>
              }
            }

            @for (row of sec.rows; track row.model; let i = $index) {
              <div class="card crow" [class.unm]="row.unmeasured" (click)="openModel(row.model)">
                <div class="top">
                  <span class="who">
                    <span class="rk">{{ row.unmeasured ? '·' : i + 1 }}</span>
                    <span class="nm">{{ row.model }}</span>
                  </span>
                  <span class="val" [class.none]="row.multiplier == null">{{ fmtMult(row.multiplier) }}</span>
                </div>
                @if (!row.unmeasured && row.multiplier != null) {
                  <div class="cbar" [class.thin]="isThinBar(row)">
                    <span [style.width.%]="costBarPct(row.multiplier)"></span>
                  </div>
                }
                <div class="cfoot">
                  <div class="sub">{{ rowSub(row) }}</div>
                  @if (!row.unmeasured && row.coins != null) {
                    <swarm-coin-stack [coins]="row.coins" [provider]="sec.provider" />
                  }
                </div>
              </div>
            }
          </div>
        }
      </div>
    }
  `,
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
