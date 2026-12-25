import { Component, computed, inject } from '@angular/core';
import { LayoutService } from '../../core/layout/layout.service';
import { summaryStatus } from '../../core/live/agent-state';
import { whenText } from '../../core/format';
import { lastEnded, runEndMs, runRowKey, showAllRow } from '../../core/live/live-math';
import { EstateState } from '../../state/estate.state';
import { ChevronComponent } from '../../ui/chevron.component';
import { NoRunsComponent } from '../../ui/no-runs.component';
import { RunLineComponent } from '../../ui/run-line.component';
import { SkeletonComponent } from '../../ui/skeleton.component';
import { StateIconComponent } from '../../ui/state-icon.component';
import { LiveRunComponent } from '../../ui/live-run.component';

@Component({
  selector: 'swarm-runs-page',
  imports: [ChevronComponent, LiveRunComponent, NoRunsComponent, RunLineComponent, SkeletonComponent, StateIconComponent],
  templateUrl: './runs.page.html',
  styleUrl: './runs.page.scss',
})
export class RunsPage {
  readonly estate = inject(EstateState);
  readonly layout = inject(LayoutService);
  readonly rowKey = runRowKey;

  readonly projects = computed(() =>
    this.estate.projectGroups().flatMap(({ key, label, finished, totalFinished }) => {
      const last = lastEnded(finished);
      if (!last) return [];
      const open = this.estate.openProjects().has(key);
      const more = showAllRow(key, { open, total: totalFinished, shown: finished.length, expanded: this.estate.expandedGroups() });
      return [{ key, label, open, more, runs: finished, total: totalFinished, last, status: summaryStatus(last) }];
    }),
  );

  /** How the newest run of a project ended, and when. */
  lastText(p: { last: Parameters<typeof runEndMs>[0] & { mtimeMs: number }; status: { word: string } }): string {
    return `${p.status.word}, ${whenText(runEndMs(p.last) ?? p.last.mtimeMs, this.estate.nowMs())}`;
  }
}
