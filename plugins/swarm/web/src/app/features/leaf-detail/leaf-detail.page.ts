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
  templateUrl: './leaf-detail.page.html',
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
  readonly outputOpen = signal<boolean>(true);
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

  readonly coverageWarning = computed(() => this.task()?.coverage?.warning ?? null);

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
    const dur = this.durationText();
    if (t.state === 'ok') {
      return this.coverageWarning()
        ? 'Finished — but it did not read everything'
        : `Finished clean in ${dur}`;
    }
    if (t.state === 'skipped') return 'Skipped';
    if (t.state === 'failed:timeout') return `Timed out after ${dur}`;
    if (t.state === 'failed:stopped') return 'Stopped by hand';
    if (t.state === 'failed') return `Failed after ${dur}`;
    if (t.state === 'blocked') return 'Blocked';
    if (t.state === 'aborted') return 'Aborted — the engine is gone';
    if (t.state === 'rate-limited') return 'Rate-limited — waiting to retry';
    if (t.state === 'quota') return 'Out of quota — waiting for the window';
    if (t.state === 'pending') return this.afterIds().length ? 'Waiting on upstream' : 'Queued';
    if (this.quietWarningSecs() != null) return `No output for ${this.quietWarningSecs()}s`;
    return `Running for ${dur}`;
  });

  readonly bannerSub = computed(() => {
    const t = this.task();
    if (!t) return '';
    const tok = `${this.totalTokensText()} tokens`;
    if (t.state === 'ok') {
      const warn = this.coverageWarning();
      return warn ? `${warn} · ${tok}` : tok;
    }
    if (t.state === 'skipped') return 'its condition was false — nothing ran';
    if (t.state === 'blocked') return 'an upstream leaf failed, so this never ran';
    if (t.state === 'pending') {
      const after = this.afterIds();
      return after.length
        ? `Starts when ${after.join(', ')} finish${after.length === 1 ? 'es' : ''}`
        : 'waiting for a free slot';
    }
    if (t.state === 'rate-limited' || t.state === 'quota') return tok;
    if (t.state === 'failed' || t.state === 'failed:timeout' || t.state === 'failed:stopped' || t.state === 'aborted') {
      return t.error ? `${tok} · ${t.error}` : tok;
    }
    return `${tok} so far`;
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

  readonly outputParts = computed(() => {
    const l = this.leaf();
    if (!l) return [];
    if (l.outputJson !== undefined && l.outputJson !== null && typeof l.outputJson === 'object') {
      return [{ kind: 'json' as const, value: l.outputJson }];
    }
    if (l.output !== undefined && l.output !== null) {
      if (typeof l.output === 'object') {
        return [{ kind: 'json' as const, value: l.output }];
      }
      if (typeof l.output === 'string' && l.output.length > 0) {
        return splitJson(l.output);
      }
      return [{ kind: 'text' as const, text: String(l.output) }];
    }
    const txt = l.text;
    return typeof txt === 'string' && txt.length > 0 ? splitJson(txt) : [];
  });

  readonly hasStructuredOutput = computed(() =>
    this.outputParts().some((c) => c.kind === 'json'),
  );

  readonly rawOutputText = computed(() => {
    const l = this.leaf();
    if (!l) return '';
    if (typeof l.output === 'string') return l.output;
    const obj = l.output !== undefined ? l.output : l.outputJson;
    if (obj !== undefined) {
      try {
        return JSON.stringify(obj, null, 2);
      } catch {
        return String(obj);
      }
    }
    return l.text ?? '';
  });

  readonly citationsSummary = computed(() => {
    const c = this.leaf()?.citations;
    if (!c) return null;
    if (Array.isArray(c)) return c.length ? `Citations: ${c.join(', ')}` : null;
    const parts: string[] = [];
    const countOf = (v: unknown): number =>
      Array.isArray(v) ? v.length : typeof v === 'number' ? v : 0;
    if (c.checked != null) parts.push(`${c.checked} checked`);
    const drifted = countOf(c.drifted);
    const refuted = countOf(c.refuted);
    if (drifted) parts.push(`${drifted} drifted`);
    if (refuted) parts.push(`${refuted} refuted`);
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
          this.outputOpen.set(true);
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
