import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

@Component({
  selector: 'swarm-status-bar',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (showCounts()) {
      <span class="counts">
        @if (okCount() > 0) { <span class="c-ok">{{ okCount() }}✓</span> }
        @if (runCount() > 0) { <span class="c-run">{{ runCount() }}◐</span> }
        @if (warnCount() > 0) { <span class="c-warn">{{ warnCount() }}⧖</span> }
        @if (badCount() > 0) { <span class="c-bad">{{ badCount() }}✗</span> }
        @if (pendCount() > 0) { <span class="c-pend">{{ pendCount() }}·</span> }
        @if (abortCount() > 0) { <span class="c-pend">{{ abortCount() }}✕</span> }
      </span>
    }
    @if (showBar()) {
      <div class="bar">
        @if (okCount() > 0) { <span [style.flex]="okCount()" style="background: var(--ok)"></span> }
        @if (badCount() > 0) { <span [style.flex]="badCount()" style="background: var(--bad)"></span> }
        @if (runCount() > 0) { <span [style.flex]="runCount()" style="background: var(--accent)"></span> }
        @if (warnCount() > 0) { <span [style.flex]="warnCount()" style="background: var(--warn)"></span> }
        @if (remCount() > 0) { <span [style.flex]="remCount()" style="background: transparent"></span> }
      </div>
    }
  `,
})
export class StatusBarComponent {
  readonly byState = input<Record<string, number>>({});
  readonly total = input<number>(0);
  readonly showCounts = input<boolean>(true);
  readonly showBar = input<boolean>(true);

  private sum(keys: readonly string[]): number {
    const map = this.byState();
    return keys.reduce((acc, k) => acc + (map[k] ?? 0), 0);
  }

  readonly okCount = computed(() => this.sum(['ok', 'skipped']));
  readonly runCount = computed(() => this.sum(['running', 'retrying']));
  readonly warnCount = computed(() => this.sum(['rate-limited', 'quota']));
  readonly badCount = computed(() => this.sum(['failed', 'failed:timeout', 'failed:stopped', 'blocked']));
  readonly pendCount = computed(() => this.sum(['pending']));
  readonly abortCount = computed(() => this.sum(['aborted']));
  readonly remCount = computed(() =>
    Math.max(0, this.total() - (this.okCount() + this.badCount() + this.runCount() + this.warnCount())),
  );
}
