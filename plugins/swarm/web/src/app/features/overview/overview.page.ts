import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { RunSummary, TaskRow } from '../../core/api/models';
import { pollEvery } from '../../core/live/poll';
import {
  STATE_GLYPH,
  fmtMult,
  fmtScore,
  fmtTok,
  runRowKey,
  stateTone,
  workTokens,
} from '../../core/live/live-math';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { ProviderChipComponent } from '../../ui/provider-chip.component';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { RunRowComponent } from '../../ui/run-row.component';

const HUB_FINISHED = 5;
const FLYOUT_KEY = 'swarm.ovFlyout';

function readFlyoutPref(): boolean {
  if (typeof localStorage === 'undefined') return true;
  try {
    const raw = localStorage.getItem(FLYOUT_KEY);
    return raw === null ? true : raw !== '0';
  } catch {
    return true;
  }
}

@Component({
  selector: 'swarm-overview-page',
  standalone: true,
  imports: [NgTemplateOutlet, RouterLink, RunRowComponent, ProviderLogoComponent, ProviderChipComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ng-template #expandedRun let-r>
      @if (detail.conflict()) {
        <div class="conflict">
          <div class="chead">Run exists in multiple roots</div>
          <ul class="cdirs">
            @for (d of detail.conflict()!.conflict ?? []; track d) {
              <li><code>{{ d }}</code></li>
            }
          </ul>
          <div class="cremedy">{{ detail.conflict()!.remedy }}</div>
        </div>
      } @else if (detail.loading() && !detail.run()) {
        <div class="empty">Loading…</div>
      } @else if (detail.run(); as run) {
        <div class="phead">
          <span>{{ run.tasks.length }} leaves</span>
          <a [routerLink]="['/run', r.project, r.name]">open run →</a>
        </div>
        <ul>
          @for (t of run.tasks; track t.id) {
            <li class="row leaf tap" (click)="openLeaf(r, t)">
              <div class="body">
                <div class="txt">
                  <div class="head">
                    <span class="name">{{ t.id }}</span>
                    <span [class]="'c-' + toneOf(t.state)">{{ glyphOf(t.state) }} {{ t.state }}</span>
                  </div>
                  <div class="meta">
                    <swarm-provider-chip [provider]="t.provider" [model]="t.model" />
                    @if (t.activity || t.error) { <span> · {{ t.error || t.activity }}</span> }
                  </div>
                </div>
                <div class="right">
                  @if (taskTokens(t); as tk) { <span>{{ tk }}</span> }
                </div>
              </div>
            </li>
          }
        </ul>
      }
    </ng-template>

    <div class="overview-grid" [class.shut]="!flyoutOpen()">
      @if (panelHasData()) {
        <div class="ovbar">
          <button
            type="button"
            class="ovtoggle"
            [class.on]="flyoutOpen()"
            [attr.aria-expanded]="flyoutOpen()"
            (click)="toggleFlyout()"
          >
            usage and cost
          </button>
        </div>
      }

      <div class="ovfeed">
        @if (estate.loading()) {
          <div class="skeleton">
            <div class="sk label"></div>
            <div class="sk"></div>
          </div>
        } @else if (estate.liveRuns().length === 0 && recentDone().length === 0) {
          <div class="empty">No runs yet</div>
        } @else {
          @if (estate.liveRuns().length > 0) {
            <div class="section">
              <span>live</span>
              <span class="line"></span>
              <small>{{ estate.liveRuns().length }}</small>
            </div>
            <div class="livegrid">
              @for (r of estate.liveRuns(); track rowKey(r)) {
                <div class="ov-item">
                  <swarm-run-row
                    [run]="r"
                    [nowMs]="estate.nowMs()"
                    [card]="true"
                    [showProject]="true"
                    (select)="toggleInlineRun($event)"
                  />
                  @if (expandedKey() === rowKey(r)) {
                    <div class="ovrun">
                      <ng-container *ngTemplateOutlet="expandedRun; context: { $implicit: r }" />
                    </div>
                  }
                </div>
              }
            </div>
          }

          @if (recentDone().length > 0) {
            <div class="section">
              <span>finished</span>
              <span class="line"></span>
              <small>latest {{ recentDone().length }}</small>
            </div>
            <ul>
              @for (r of recentDone(); track rowKey(r)) {
                <swarm-run-row
                  [run]="r"
                  [nowMs]="estate.nowMs()"
                  [card]="false"
                  [hideRailPath]="true"
                  [showProject]="true"
                  (select)="toggleInlineRun($event)"
                />
                @if (expandedKey() === rowKey(r)) {
                  <li class="ovrun">
                    <ng-container *ngTemplateOutlet="expandedRun; context: { $implicit: r }" />
                  </li>
                }
              }
            </ul>
          }
        }
      </div>

      @if (flyoutOpen() && panelHasData()) {
        <aside class="ovpanel">
          @if (usageRows().length > 0) {
            <div class="phead">
              <span>usage</span>
              <a routerLink="/usage">view all →</a>
            </div>
            @for (u of usageRows(); track u.provider) {
              <div class="upc ov-u">
                <div class="top">
                  <span class="nm">
                    <swarm-provider-logo [provider]="u.provider" />
                    {{ u.provider }}
                  </span>
                  <span class="val" [class.ok]="u.left != null && u.left > 40" [class.bad]="u.left != null && u.left <= 15" [class.warn]="u.left != null && u.left > 15 && u.left <= 40">
                    {{ u.left != null ? u.left + '%' : '—' }}
                  </span>
                </div>
                @if (u.left != null) {
                  <div class="ubar">
                    <span [style.width.%]="u.left" [class.bad]="u.left <= 15" [class.warn]="u.left > 15 && u.left <= 40"></span>
                  </div>
                }
              </div>
            }
          }

          @if (estate.grading() && bestValueRows().length > 0) {
            <div class="phead">
              <span>best value</span>
              <a routerLink="/cost">cost →</a>
            </div>
            @for (b of bestValueRows(); track b.provider) {
              <div class="ov-chero tap" (click)="openModel(b.model)">
                <swarm-provider-logo [provider]="b.provider" />
                <span class="nm">{{ b.model }}</span>
                <span class="sc">{{ b.score }}</span>
                <span class="ml">{{ b.mult }}</span>
              </div>
            }
          }
        </aside>
      }
    </div>
  `,
})
export class OverviewPage implements OnInit, OnDestroy {
  readonly estate = inject(EstateState);
  readonly analytics = inject(AnalyticsState);
  readonly detail = inject(RunDetailState);
  private readonly router = inject(Router);
  private readonly subs = new Subscription();

  private readonly usagePoll$ = pollEvery(this.estate.usagePollMs);
  private readonly statsPoll$ = pollEvery(this.estate.statsPollMs);

  readonly flyoutOpen = signal<boolean>(readFlyoutPref());
  readonly expandedKey = signal<string | null>(null);
  readonly recentDone = computed(() => this.estate.recentFinished().slice(0, HUB_FINISHED));

  readonly usageRows = computed(() => {
    const usages = this.analytics.usage()?.usages ?? [];
    return usages.map((u) => {
      const lim = (u.limits ?? []).find((l) => l.kind !== 'weekly_scoped' && (l.kind === 'weekly_all' || l.kind === 'weekly' || l.kind === 'week'))
        ?? (u.limits ?? []).find((l) => l.kind !== 'weekly_scoped');
      const left = u.state === 'exhausted' && (!lim || lim.percent >= 100)
        ? 0
        : lim ? Math.max(0, Math.min(100, Math.round(100 - lim.percent))) : null;
      return { provider: u.provider, left };
    });
  });

  readonly bestValueRows = computed(() =>
    (this.analytics.cost()?.sections ?? [])
      .filter((s) => s.best)
      .map((s) => ({
        provider: s.provider,
        model: s.best!.model,
        score: fmtScore(s.best!.weighted),
        mult: fmtMult(s.best!.multiplier),
      })),
  );

  readonly panelHasData = computed(() =>
    this.usageRows().length > 0 || (this.estate.grading() && this.bestValueRows().length > 0),
  );

  ngOnInit(): void {
    this.analytics.loadUsage();
    this.analytics.loadCost();
    this.analytics.loadPerf();
    this.subs.add(this.usagePoll$.subscribe(() => this.analytics.loadUsage(true)));
    this.subs.add(
      this.statsPoll$.subscribe(() => {
        this.analytics.loadCost(true);
        this.analytics.loadPerf(undefined, undefined, true);
      }),
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
    if (this.expandedKey()) this.detail.stop();
  }

  rowKey(r: RunSummary): string {
    return runRowKey(r);
  }

  toggleFlyout(): void {
    const next = !this.flyoutOpen();
    this.flyoutOpen.set(next);
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(FLYOUT_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
    }
  }

  toggleInlineRun(r: RunSummary): void {
    const k = runRowKey(r);
    if (this.expandedKey() === k) {
      this.expandedKey.set(null);
      this.detail.stop();
    } else {
      this.expandedKey.set(k);
      this.detail.watch(r.project, r.name);
    }
  }

  openLeaf(r: RunSummary, t: TaskRow): void {
    void this.router.navigate(['/run', r.project, r.name, 'leaf', t.id]);
  }

  openModel(model: string): void {
    void this.router.navigate(['/perf/model', model]);
  }

  toneOf(state: string): string {
    return stateTone(state);
  }

  glyphOf(state: string): string {
    return STATE_GLYPH[state] ?? '?';
  }

  taskTokens(t: TaskRow): string | null {
    const n = workTokens(t.tokens);
    return n > 0 ? fmtTok(n) : null;
  }
}
