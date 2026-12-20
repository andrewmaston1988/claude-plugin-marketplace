import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router } from '@angular/router';
import { RunSummary } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { projectOpen, runRowKey, showAllRow } from '../../core/live/live-math';
import { EstateState } from '../../state/estate.state';
import { RunRowComponent } from '../../ui/run-row.component';

@Component({
  selector: 'swarm-runs-page',
  standalone: true,
  imports: [RunRowComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './runs.page.html',
})
export class RunsPage {
  readonly estate = inject(EstateState);
  readonly layout = inject(LayoutService);
  private readonly router = inject(Router);

  rowKey(r: RunSummary): string {
    return runRowKey(r);
  }

  isOpen(key: string): boolean {
    return projectOpen(key, this.estate.openProjects());
  }

  canShowAll(key: string, total: number, shown: number): boolean {
    return showAllRow(key, {
      open: this.isOpen(key),
      total,
      shown,
      expanded: this.estate.expandedGroups(),
    });
  }

  openRun(r: RunSummary): void {
    void this.router.navigate(['/run', r.project, r.name]);
  }
}
