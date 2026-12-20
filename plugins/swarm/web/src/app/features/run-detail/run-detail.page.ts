import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { LayoutService } from '../../core/layout/layout.service';
import { fmtDur, fmtTok, quietSecs, runEnded, stateTone, workTokens } from '../../core/live/live-math';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { RunGraphComponent } from '../../ui/run-graph.component';
import { StatusBarComponent } from '../../ui/status-bar.component';

@Component({
  selector: 'swarm-run-detail-page',
  standalone: true,
  imports: [RouterLink, StatusBarComponent, RunGraphComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="run-wrap">
      @if (detail.loading() && !detail.run()) {
        <div class="skeleton">
          <div class="sk hero"></div>
          <div class="sk"></div>
        </div>
      } @else if (detail.conflict()) {
        <div class="conflict">
          <div class="chead">Run exists in multiple roots</div>
          <ul class="cdirs">
            @for (d of conflictDirs(); track d) {
              <li><code>{{ d }}</code></li>
            }
          </ul>
          <div class="cremedy">{{ detail.conflict()!.remedy ?? detail.conflict()!.message ?? 'Remove or rename one directory to resolve.' }}</div>
        </div>
      } @else if (detail.error()) {
        <div class="note">Could not load run: <code>{{ detail.error() }}</code></div>
      } @else if (detail.run(); as run) {
        @if (layout.isDesktop()) {
          <div class="run-kpis">
            <div
              class="banner"
              [class]="bannerTone()"
              [class.tap]="!!primaryDocLink()"
              (click)="openPrimaryDoc()"
            >
              <span class="ic" [class.bare]="!ended()">
                @if (!ended()) {
                  <svg width="24" height="24" viewBox="0 0 24 24">
                    <circle cx="12" cy="12" r="5" fill="var(--accent)" />
                    <circle class="ring" cx="12" cy="12" r="9" />
                  </svg>
                } @else {
                  {{ bannerGlyph() }}
                }
              </span>
              <div class="txt">
                <div class="lbl" style="font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--bn-sub)">status</div>
                <div class="t">{{ bannerTitle() }}</div>
                <div class="s">{{ run.groupLabel ?? run.project }} · {{ run.tasks.length }} leaves</div>
              </div>
              @if (primaryDocLink()) { <span class="go" aria-hidden="true">›</span> }
            </div>

            <div class="stat-box">
              <span class="lbl">elapsed</span>
              <span class="big">{{ runElapsed() }}</span>
            </div>

            <div class="stat-box">
              <span class="lbl">tokens</span>
              <span class="big">{{ runTokens() }}</span>
              <swarm-status-bar [byState]="runByState()" [total]="run.tasks.length" [showCounts]="false" />
            </div>
          </div>
        } @else {
          <div
            class="banner"
            [class]="bannerTone()"
            [class.tap]="!!primaryDocLink()"
            (click)="openPrimaryDoc()"
          >
            <span class="ic" [class.bare]="!ended()">
              @if (!ended()) {
                <svg width="24" height="24" viewBox="0 0 24 24">
                  <circle cx="12" cy="12" r="5" fill="var(--accent)" />
                  <circle class="ring" cx="12" cy="12" r="9" />
                </svg>
              } @else {
                {{ bannerGlyph() }}
              }
            </span>
            <div class="txt">
              <div class="t">{{ bannerTitle() }}</div>
              <div class="s">{{ run.groupLabel ?? run.project }} · {{ runElapsed() }} · {{ run.tasks.length }} leaves</div>
            </div>
            @if (primaryDocLink()) { <span class="go" aria-hidden="true">›</span> }
          </div>

          <div class="totals">
            <swarm-status-bar [byState]="runByState()" [total]="run.tasks.length" [showBar]="false" />
            <span class="meta">{{ runTokens() }}</span>
            <swarm-status-bar [byState]="runByState()" [total]="run.tasks.length" [showCounts]="false" />
          </div>
        }

        @if (run.reportPath || run.reportHtmlPath || run.digestPath) {
          <div class="actionbar">
            @if (run.reportPath || run.reportHtmlPath) {
              <a class="primary" [routerLink]="['/run', run.project, run.name, 'report']">Open report</a>
            }
            @if (run.digestPath) {
              <a class="secondary" [routerLink]="['/run', run.project, run.name, 'digest']">Open digest</a>
            }
          </div>
        }

        <swarm-run-graph
          [run]="run"
          [closedWaves]="detail.closedWaves()"
          [nowMs]="estate.nowMs()"
          [focusId]="focusId()"
          (waveToggle)="detail.toggleWave($event)"
          (waveOpenRequest)="detail.openWave($event)"
        />
      }
    </div>
  `,
})
export class RunDetailPage implements OnInit, OnDestroy {
  readonly detail = inject(RunDetailState);
  readonly estate = inject(EstateState);
  readonly layout = inject(LayoutService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly subs = new Subscription();

  readonly focusId = signal<string | null>(null);

  readonly ended = computed(() => runEnded(this.detail.run()));
  readonly runByState = computed(() => this.detail.run()?.totals?.byState ?? this.detail.run()?.byState ?? {});
  readonly conflictDirs = computed(() => this.detail.conflict()?.conflict ?? this.detail.conflict()?.dirs ?? []);

  readonly primaryDocLink = computed<string[] | null>(() => {
    const r = this.detail.run();
    if (!r) return null;
    if (r.reportPath || r.reportHtmlPath) return ['/run', r.project, r.name, 'report'];
    if (r.digestPath) return ['/run', r.project, r.name, 'digest'];
    return null;
  });

  readonly bannerTone = computed(() => {
    const r = this.detail.run();
    if (!r) return '';
    const bad = r.tasks.some((t) => stateTone(t.state) === 'bad');
    const threshold = Math.round((r.quietWarnMs ?? 60_000) / 1000);
    const now = this.estate.nowMs();
    const quiet = r.tasks.some((t) => {
      if (t.quiet) return true;
      const q = quietSecs(t, now);
      return q != null && q >= threshold;
    });
    const warn = r.tasks.some((t) => stateTone(t.state) === 'warn');
    if (r.abortedMs || r.stoppedMs || bad) return 'bad';
    if (!this.ended()) return quiet || warn ? 'slow' : '';
    return 'ok';
  });

  readonly bannerGlyph = computed(() => {
    const tone = this.bannerTone();
    if (tone === 'ok') return '✓';
    if (tone === 'bad') return '✗';
    if (tone === 'slow') return '!';
    return '◐';
  });

  readonly bannerTitle = computed(() => {
    const r = this.detail.run();
    if (!r) return '';
    if (r.abortedMs) return 'Aborted';
    if (r.stoppedMs) return 'Stopped';
    if (!this.ended()) return this.bannerTone() === 'slow' ? 'Running · slow' : 'Running';
    return this.bannerTone() === 'bad' ? 'Finished with failures' : 'Completed';
  });

  readonly runElapsed = computed(() => {
    const r = this.detail.run();
    if (!r) return '—';
    if (!this.ended()) return fmtDur(this.estate.nowMs() - r.startedMs);
    return fmtDur(r.durationMs ?? (r.finishedMs ? r.finishedMs - r.startedMs : null));
  });

  readonly runTokens = computed(() => {
    const r = this.detail.run();
    if (!r) return '—';
    const sum = r.tasks.reduce((acc, t) => acc + workTokens(t.tokens), 0);
    const total = sum || workTokens(r.totals?.tokens ?? r.tokens);
    const tok = fmtTok(total);
    return r.costText ? `${tok} · ${r.costText}` : tok;
  });

  ngOnInit(): void {
    this.subs.add(
      this.route.paramMap.subscribe((params) => {
        const project = params.get('project');
        const name = params.get('name');
        if (project && name) {
          this.detail.watch(project, name);
        }
      }),
    );
    this.subs.add(
      this.route.queryParamMap.subscribe((q) => {
        this.focusId.set(q.get('focus'));
      }),
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
    this.detail.stop();
  }

  openPrimaryDoc(): void {
    const link = this.primaryDocLink();
    if (link) void this.router.navigate(link);
  }
}
