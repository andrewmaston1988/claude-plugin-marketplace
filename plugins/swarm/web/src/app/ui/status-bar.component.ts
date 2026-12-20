import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

@Component({
  selector: 'swarm-status-bar',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './status-bar.component.html',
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
