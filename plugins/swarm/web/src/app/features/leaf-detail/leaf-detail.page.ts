import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Subscription, catchError, of, switchMap } from 'rxjs';
import { LeafDetail } from '../../core/api/models';
import { SwarmApiService } from '../../core/api/swarm-api.service';
import {
  STATE_GLYPH,
  elapsedText,
  fmtTok,
  quietSecs,
  stateTone,
  workTokens,
} from '../../core/live/live-math';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { JsonViewerComponent, splitJson } from '../../ui/json-viewer.component';
import { ProviderChipComponent } from '../../ui/provider-chip.component';

@Component({
  selector: 'swarm-leaf-detail-page',
  standalone: true,
  imports: [RouterLink, ProviderChipComponent, JsonViewerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="leaf-grid">
      @if (loading() && !task()) {
        <div class="skeleton">
          <div class="sk hero"></div>
          <div class="sk"></div>
        </div>
      } @else if (error()) {
        <div class="note">Could not load leaf: <code>{{ error() }}</code></div>
      } @else {
        @if (task(); as t) {
          <div class="banner" [class]="bannerClass()">
            <span class="ic" [class.bare]="t.state === 'running'">
              @if (t.state === 'running') {
                <svg width="24" height="24" viewBox="0 0 24 24">
                  <circle cx="12" cy="12" r="5" fill="var(--accent)" />
                  <circle class="ring" cx="12" cy="12" r="9" />
                </svg>
              } @else {
                {{ glyph(t.state) }}
              }
            </span>
            <div class="txt">
              <div class="t">{{ bannerVerdict() }}</div>
              <div class="s">{{ bannerSub() }}</div>
            </div>
          </div>

          <div class="chips hero">
            <span class="vchip" [class]="tone(t.state)">{{ glyph(t.state) }} {{ t.state }}</span>
            @if (t.model) {
              <swarm-provider-chip [provider]="t.provider" [model]="t.model" [link]="['/perf/model', t.model]" />
            }
            @if (t.kind && t.kind !== 'leaf') {
              <span class="vchip">{{ t.kind }}</span>
            }
            <a class="vchip back" [routerLink]="['/run', project(), runName()]" [queryParams]="{ focus: leafId() }">‹ waves</a>
          </div>
        }

        <div class="card flush leaf-out">
          @if (leaf()?.prompt) {
            <div class="disc" (click)="promptOpen.set(!promptOpen())">
              <span>Prompt</span>
              <svg class="chev" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                @if (promptOpen()) { <path d="M3.5 6L8 10.5L12.5 6" /> } @else { <path d="M6 3.5L10.5 8L6 12.5" /> }
              </svg>
            </div>
            @if (promptOpen()) {
              <div class="dbody">
                <pre class="out">{{ leaf()!.prompt }}</pre>
              </div>
            }
          }

          <div class="disc" (click)="outputOpen.set(!outputOpen())">
            <span>{{ leaf()?.authored ? 'Authored output' : 'Output' }}</span>
            <span style="display:flex;align-items:center;gap:10px">
              @if (outputOpen() && hasStructuredOutput()) {
                <button type="button" class="faint" style="font-size:11px" (click)="toggleRaw($event)">
                  {{ rawMode() ? 'prettify' : 'raw' }}
                </button>
              }
              <svg class="chev" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                @if (outputOpen()) { <path d="M3.5 6L8 10.5L12.5 6" /> } @else { <path d="M6 3.5L10.5 8L6 12.5" /> }
              </svg>
            </span>
          </div>
          @if (outputOpen()) {
            <div class="dbody">
              @if (leaf()?.error) {
                <pre class="out c-bad">{{ leaf()!.error }}</pre>
              } @else if (rawMode()) {
                <pre class="out">{{ rawOutputText() }}</pre>
              } @else if (leaf()?.output !== undefined) {
                <div class="json">
                  <swarm-json-viewer [value]="leaf()!.output" />
                </div>
              } @else if (textChunks().length > 0) {
                @for (ch of textChunks(); track $index) {
                  @if (ch.kind === 'json') {
                    <div class="json"><swarm-json-viewer [value]="ch.value" /></div>
                  } @else {
                    <pre class="out">{{ ch.text }}</pre>
                  }
                }
              } @else {
                <div class="empty">No output recorded yet.</div>
              }
            </div>
          }

          @if (citationsSummary(); as cite) {
            <div class="cite">{{ cite }}</div>
          }
        </div>

        <div class="leaf-side">
          @if (task(); as t) {
            <div class="card">
              <div class="cl">
                <span>position in graph</span>
                <span>{{ graphPosLabel() }}</span>
              </div>
              <div class="gr">
                <span class="k">after</span>
                <span class="fchips">
                  @if (afterIds().length === 0) {
                    <span class="faint">root</span>
                  } @else {
                    @for (id of afterIds(); track id) {
                      <a class="fchip" [routerLink]="['/run', project(), runName(), 'leaf', id]">{{ id }}</a>
                    }
                  }
                </span>
              </div>
              <div class="gr">
                <span class="k">feeds</span>
                <span class="fchips">
                  @if (feedsIds().length === 0) {
                    <span class="faint">last</span>
                  } @else {
                    @for (id of feedsIds(); track id) {
                      <a class="fchip" [routerLink]="['/run', project(), runName(), 'leaf', id]">{{ id }}</a>
                    }
                  }
                </span>
              </div>
              <div class="cf">
                <span>{{ durationText() }}</span>
                <a class="show" [routerLink]="['/run', project(), runName()]" [queryParams]="{ focus: leafId() }">Show in tree ›</a>
              </div>
            </div>
          }

          <div class="card">
            <div class="cl">
              <span>tokens</span>
              @if (costLabel()) { <b>{{ costLabel() }}</b> } @else { <span>{{ totalTokensText() }}</span> }
            </div>
            @if (tokenSplit(); as sp) {
              <div class="segbar">
                <span style="background: var(--accent)" [style.width.%]="sp.inPct"></span>
                <span style="background: var(--ok)" [style.width.%]="sp.outPct"></span>
              </div>
              <div class="legend">
                <span><i style="background: var(--accent)"></i>input {{ sp.inText }}</span>
                <span><i style="background: var(--ok)"></i>output {{ sp.outText }}</span>
              </div>
              @if (sp.cacheReadText) {
                <div class="meta faint" style="margin-top: 6px">cache read {{ sp.cacheReadText }} (excluded from work)</div>
              }
            } @else if (task()?.noSplit) {
              <div class="meta faint">live split unavailable for this runner</div>
            } @else {
              <div class="meta faint">No token breakdown recorded yet.</div>
            }
          </div>
        </div>
      }
    </div>
  `,
})
export class LeafDetailPage implements OnInit, OnDestroy {
  private readonly api = inject(SwarmApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly detail = inject(RunDetailState);
  private readonly estate = inject(EstateState);
  private sub: Subscription | null = null;

  readonly project = signal<string>('');
  readonly runName = signal<string>('');
  readonly leafId = signal<string>('');
  readonly leaf = signal<LeafDetail | null>(null);
  readonly loading = signal<boolean>(true);
  readonly error = signal<string | null>(null);
  readonly promptOpen = signal<boolean>(false);
  readonly outputOpen = signal<boolean>(false);
  readonly rawMode = signal<boolean>(false);

  readonly task = computed(() =>
    this.detail.run()?.tasks.find((t) => t.id === this.leafId()) ?? null,
  );

  readonly quietWarningSecs = computed(() => {
    const t = this.task();
    if (!t) return null;
    const q = quietSecs(t, this.estate.nowMs());
    const threshold = Math.round((this.detail.run()?.quietWarnMs ?? 60_000) / 1000);
    return q != null && q >= threshold ? q : null;
  });

  readonly coverageWarning = computed(() => {
    const c = this.task()?.coverage;
    if (!c || c.mustRead <= 0 || c.present >= c.mustRead) return null;
    return `read ${c.present} of ${c.mustRead} required files`;
  });

  readonly bannerClass = computed(() => {
    const t = this.task();
    if (!t) return '';
    if (this.quietWarningSecs() != null || this.coverageWarning()) return 'slow';
    const tn = stateTone(t.state);
    if (tn === 'ok') return 'ok';
    if (tn === 'bad') return 'bad';
    if (tn === 'warn') return 'slow';
    if (tn === 'pend') return 'queued';
    return '';
  });

  readonly bannerVerdict = computed(() => {
    const t = this.task();
    if (!t) return '';
    if (this.quietWarningSecs() != null) return `Running · quiet ${this.quietWarningSecs()}s`;
    if (this.coverageWarning()) return `Completed · ${this.coverageWarning()}`;
    if (t.state === 'ok') return 'Completed';
    if (t.state === 'running') return 'Running';
    return t.state;
  });

  readonly bannerSub = computed(() => {
    const t = this.task();
    if (!t) return '';
    const parts = [`wave ${(t.depth ?? 0) + 1}`];
    const dur = this.durationText();
    if (dur !== '—') parts.push(dur);
    if (t.error) parts.push(t.error);
    else if (t.activity) parts.push(t.activity);
    return parts.join(' · ');
  });

  readonly durationText = computed(() => {
    const t = this.task();
    if (!t) return '—';
    return elapsedText(t, this.estate.nowMs()) ?? '—';
  });

  readonly turnsCount = computed(() =>
    this.leaf()?.numTurns ?? this.task()?.numTurns ?? this.leaf()?.turns ?? this.task()?.turns ?? null,
  );

  readonly graphPosLabel = computed(() => {
    const tasks = this.detail.run()?.tasks ?? [];
    const idx = tasks.findIndex((t) => t.id === this.leafId());
    const t = this.task();
    const parts: string[] = [];
    if (idx >= 0) parts.push(`leaf ${idx + 1} of ${tasks.length}`);
    if (t) parts.push(`wave ${(t.depth ?? 0) + 1}`);
    const turns = this.turnsCount();
    if (turns != null) parts.push(`${turns} ${turns === 1 ? 'turn' : 'turns'}`);
    return parts.join(' · ');
  });

  readonly afterIds = computed(() => {
    const t = this.task();
    return t?.after ?? t?.dependsOn ?? [];
  });

  readonly feedsIds = computed(() => {
    const t = this.task();
    if (t?.feeds?.length) return t.feeds;
    const id = this.leafId();
    return (this.detail.run()?.tasks ?? [])
      .filter((other) => (other.after ?? other.dependsOn ?? []).includes(id))
      .map((other) => other.id);
  });

  readonly costLabel = computed(() => this.leaf()?.costText ?? this.task()?.costText ?? '');

  readonly totalTokensText = computed(() => {
    const tok = this.leaf()?.tokens ?? this.task()?.tokens;
    return fmtTok(workTokens(tok));
  });

  readonly tokenSplit = computed(() => {
    const raw = this.leaf()?.tokens ?? this.task()?.tokens;
    if (!raw || typeof raw === 'number') return null;
    const inp = (raw.input ?? 0) + (raw.cacheCreation ?? 0);
    const out = raw.output ?? 0;
    const tot = inp + out;
    if (tot <= 0) return null;
    return {
      inPct: Math.round((inp / tot) * 100),
      outPct: Math.max(0, 100 - Math.round((inp / tot) * 100)),
      inText: fmtTok(inp),
      outText: fmtTok(out),
      cacheReadText: raw.cacheRead && raw.cacheRead > 0 ? fmtTok(raw.cacheRead) : null,
    };
  });

  readonly textChunks = computed(() => {
    const txt = this.leaf()?.text;
    return typeof txt === 'string' && txt.length > 0 ? splitJson(txt) : [];
  });

  readonly hasStructuredOutput = computed(() => {
    if (this.leaf()?.output !== undefined) return true;
    return this.textChunks().some((c) => c.kind === 'json');
  });

  readonly rawOutputText = computed(() => {
    const l = this.leaf();
    if (!l) return '';
    if (l.output !== undefined) {
      try {
        return typeof l.output === 'string' ? l.output : JSON.stringify(l.output, null, 2);
      } catch {
        return String(l.output);
      }
    }
    return l.text ?? '';
  });

  readonly citationsSummary = computed(() => {
    const c = this.leaf()?.citations;
    if (!c) return null;
    if (Array.isArray(c)) return c.length ? `Citations: ${c.join(', ')}` : null;
    const parts: string[] = [];
    if (c.checked != null) parts.push(`${c.checked} checked`);
    if (c.drifted) parts.push(`${c.drifted} drifted`);
    if (c.refuted) parts.push(`${c.refuted} refuted`);
    return parts.length ? `Citations: ${parts.join(' · ')}` : null;
  });

  ngOnInit(): void {
    this.sub = this.route.paramMap
      .pipe(
        switchMap((params) => {
          const p = params.get('project') ?? '';
          const n = params.get('name') ?? '';
          const id = params.get('id') ?? '';
          this.project.set(p);
          this.runName.set(n);
          this.leafId.set(id);
          this.outputOpen.set(false);
          this.promptOpen.set(false);
          this.rawMode.set(false);
          this.detail.watch(p, n);
          this.loading.set(true);
          this.error.set(null);
          return this.api.getLeaf(p, n, id).pipe(
            catchError((err: unknown) => {
              if (err instanceof HttpErrorResponse && err.status === 404) {
                this.leaf.set(null);
                this.error.set(null);
                this.loading.set(false);
                return of(null);
              }
              this.error.set(err instanceof Error ? err.message : 'failed to load leaf');
              this.loading.set(false);
              return of(null);
            }),
          );
        }),
      )
      .subscribe((data) => {
        if (data) this.leaf.set(data);
        this.loading.set(false);
      });
  }

  ngOnDestroy(): void {
    this.sub?.unsubscribe();
    this.detail.stop();
  }

  toggleRaw(ev: Event): void {
    ev.stopPropagation();
    this.rawMode.update((v) => !v);
  }

  tone(state: string): string {
    return stateTone(state);
  }

  glyph(state: string): string {
    return STATE_GLYPH[state] ?? '?';
  }
}
