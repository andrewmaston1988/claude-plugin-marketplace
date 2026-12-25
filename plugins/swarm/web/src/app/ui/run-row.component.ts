import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RunSummary } from '../core/api/models';
import { runTitle } from '../core/names';
import {
  PROVIDER_KEY,
  abortCounts,
  agoText,
  fmtDur,
  fmtTok,
  runState,
  workTokens,
} from '../core/live/live-math';
import { ProviderLogoComponent, hasProviderLogo } from './provider-logo.component';
import { StatusBarComponent } from './status-bar.component';

interface StackItem {
  key: string;
  label: string;
  hasLogo: boolean;
  running: boolean;
  zIndex: number;
  delay: string | null;
}

@Component({
  selector: 'swarm-run-row',
  standalone: true,
  imports: [NgTemplateOutlet, StatusBarComponent, ProviderLogoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-row.component.html',
})
export class RunRowComponent {
  readonly run = input.required<RunSummary>();
  readonly title = computed(() => runTitle(this.run().name));
  readonly nowMs = input<number>(Date.now());
  readonly card = input<boolean>(false);
  readonly tableRow = input<boolean>(false);
  readonly hideRailPath = input<boolean>(false);
  readonly showProject = input<boolean>(false);
  readonly select = output<RunSummary>();

  readonly projectLabel = computed(() => this.run().groupLabel ?? this.run().project);
  readonly runTotal = computed(() => this.run().leaves ?? this.run().total ?? 0);

  readonly displayByState = computed(() => {
    const r = this.run();
    if (!r.active && !r.finishedMs) return abortCounts(r.byState);
    return r.byState ?? {};
  });

  readonly state = computed(() => runState({ ...this.run(), byState: this.displayByState() }));

  readonly isStale = computed(() => {
    const r = this.run();
    return !r.active && !r.finishedMs && !r.aborted && !r.stopped;
  });

  readonly tokensText = computed(() => {
    const t = workTokens(this.run().tokens);
    return t > 0 ? fmtTok(t) : '';
  });

  readonly providerStack = computed<StackItem[]>(() => {
    const r = this.run();
    const done = !this.card();
    const runningSet = new Set((r.providersRunning ?? []).map((p) => PROVIDER_KEY(p)));
    const entries: Array<[string, number]> = r.providerTokens
      ? Object.entries(r.providerTokens)
          .filter(([p]) => p !== 'unknown')
          .sort((a, b) => b[1] - a[1])
      : (r.providers ?? []).filter((p) => p !== 'unknown').map((p) => [p, 0]);

    const ordered = done
      ? entries
      : [
          ...entries.filter(([p]) => runningSet.has(PROVIDER_KEY(p))),
          ...entries.filter(([p]) => !runningSet.has(PROVIDER_KEY(p))),
        ];

    return ordered.map(([raw], i) => {
      const key = PROVIDER_KEY(raw);
      const isRunning = !done && runningSet.has(key);
      return {
        key,
        label: raw,
        hasLogo: hasProviderLogo(key),
        running: isRunning,
        zIndex: ordered.length - i,
        delay: isRunning ? `0s,${(0.9 + i * 1.2).toFixed(1)}s` : null,
      };
    });
  });

  readonly dotColor = computed(() => {
    const s = this.state();
    if (s === 'run') return 'var(--accent)';
    if (s === 'bad') return 'var(--bad)';
    if (s === 'warn') return 'var(--warn)';
    if (this.isStale()) return 'var(--rule)';
    return 'var(--ok)';
  });

  readonly liveElapsed = computed(() => fmtDur(this.nowMs() - this.run().startedMs));

  readonly finishedWhen = computed(() => {
    const r = this.run();
    const now = this.nowMs();
    if (r.aborted) return `aborted · engine gone · ${agoText(r.mtimeMs, now)}`;
    if (r.stopped) return `stopped · ${agoText(r.mtimeMs, now)}`;
    if (!r.finishedMs) return `stale · last event ${agoText(r.mtimeMs, now)}`;
    return agoText(r.finishedMs, now);
  });

  activate(): void {
    this.select.emit(this.run());
  }
}
