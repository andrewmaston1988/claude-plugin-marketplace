import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RunSummary } from '../core/api/models';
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
  template: `
    <ng-template #providerStackTpl let-live="live">
      @if (providerStack().length > 0) {
        <span class="pstack">
          @for (p of providerStack(); track p.key) {
            <span
              class="pitem"
              [class.pulse]="live && p.running"
              [class.dim]="live && !p.running"
              [style.z-index]="p.zIndex"
              [style.animation-delay]="live ? p.delay : null"
            >
              @if (p.hasLogo) {
                <swarm-provider-logo [provider]="p.key" [chip]="true" />
              } @else {
                <span class="pinit" role="img" [attr.aria-label]="p.label">{{ p.label[0].toUpperCase() }}</span>
              }
            </span>
          }
        </span>
      }
    </ng-template>

    @if (card()) {
      <div
        class="card rcard tap"
        [class.bad]="state() === 'bad'"
        [class.warn]="state() === 'warn'"
        (click)="activate()"
      >
        <div class="rh">
          @if (state() === 'run') {
            <span class="rspin" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="16" height="16">
                <circle cx="12" cy="12" r="5" fill="var(--accent)" />
                <circle class="ring" cx="12" cy="12" r="9" />
              </svg>
            </span>
          } @else {
            <span class="rdot" [style.background]="dotColor()"></span>
          }
          <span class="nm">{{ run().name }}</span>
          <ng-container *ngTemplateOutlet="providerStackTpl; context: { live: true }" />
          <span class="tm">{{ liveElapsed() }}</span>
        </div>
        <div class="rs">
          @if (showProject()) {
            <span>{{ projectLabel() }} · </span>
          }
          <swarm-status-bar [byState]="displayByState()" [total]="runTotal()" [showBar]="false" />
          {{ runTotal() }} leaves
          @if (run().waves != null) { · {{ run().waves }} {{ run().waves === 1 ? 'wave' : 'waves' }} }
          @if (tokensText()) { · {{ tokensText() }} }
          @if (run().costText) { · {{ run().costText }} }
        </div>
        <div class="rbar">
          <swarm-status-bar [byState]="displayByState()" [total]="runTotal()" [showCounts]="false" />
        </div>
      </div>
    } @else if (tableRow()) {
      <li class="row rrow tap" (click)="activate()">
        <svg class="rail" viewBox="0 0 56 44" width="56" height="44" preserveAspectRatio="none" aria-hidden="true">
          @if (!hideRailPath()) {
            <path d="M12 0v44" stroke="var(--rule)" stroke-width="2" />
          }
          @if (isStale()) {
            <circle cx="12" cy="22" r="5" fill="var(--ground)" stroke="var(--rule)" stroke-width="2" />
          } @else {
            <circle cx="12" cy="22" r="5" [attr.fill]="dotColor()" />
          }
        </svg>
        <div class="rcell rc-name">
          <span class="name">{{ run().name }}</span>
          <ng-container *ngTemplateOutlet="providerStackTpl; context: { live: false }" />
        </div>
        <div class="rcell rc-state">
          <swarm-status-bar [byState]="displayByState()" [total]="runTotal()" [showBar]="false" />
        </div>
        <div class="rcell rc-when faint">{{ finishedWhen() }}</div>
        <div class="rcell rc-tok faint">
          {{ tokensText() || '—' }}@if (run().costText) { · {{ run().costText }} }
        </div>
        <div class="rcell rc-leaves faint">
          {{ runTotal() }}@if (run().hasDigest) { · digest }
        </div>
        <span class="chev faint" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6 3.5L10.5 8L6 12.5" />
          </svg>
        </span>
      </li>
    } @else {
      <li class="row tap" (click)="activate()">
        <svg class="rail" viewBox="0 0 56 56" width="56" height="56" preserveAspectRatio="none" aria-hidden="true">
          @if (!hideRailPath()) {
            <path d="M12 0v56" stroke="var(--rule)" stroke-width="2" />
          }
          @if (isStale()) {
            <circle cx="12" cy="28" r="5" fill="var(--ground)" stroke="var(--rule)" stroke-width="2" />
          } @else {
            <circle cx="12" cy="28" r="5" [attr.fill]="dotColor()" />
          }
        </svg>
        <div class="body" style="flex-direction: row; align-items: center; gap: 8px">
          <div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px">
            <span style="display: flex; align-items: center; gap: 4px; min-width: 0">
              <span class="name" style="font-size: 14px; color: #c9cdd8">{{ run().name }}</span>
              <ng-container *ngTemplateOutlet="providerStackTpl; context: { live: false }" />
            </span>
            <span class="meta faint">
              @if (showProject()) { {{ projectLabel() }} · }{{ finishedWhen() }} ·
              <swarm-status-bar [byState]="displayByState()" [total]="runTotal()" [showBar]="false" />
              · {{ tokensText() || '—' }}@if (run().costText) { · {{ run().costText }} }@if (run().hasDigest) { · digest }
            </span>
          </div>
          <span class="chev faint" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 3.5L10.5 8L6 12.5" />
            </svg>
          </span>
        </div>
      </li>
    }
  `,
})
export class RunRowComponent {
  readonly run = input.required<RunSummary>();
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
