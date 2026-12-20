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
  template: `
    @if (estate.loading()) {
      <div class="skeleton">
        <div class="sk label"></div>
        <div class="sk"></div>
        <div class="sk"></div>
        <div class="sk"></div>
      </div>
    } @else if (estate.error()) {
      <div class="note">Could not load runs: <code>{{ estate.error() }}</code></div>
    } @else if (estate.runs().length === 0) {
      <div class="empty">No runs yet</div>
    } @else {
      @for (group of estate.projectGroups(); track group.key) {
        @if (group.live.length > 0) {
          <div class="section">
            <span>{{ group.label }}</span>
            <span class="line"></span>
            <small>{{ group.live.length }} running</small>
          </div>
          <div class="livegrid">
            @for (r of group.live; track rowKey(r)) {
              <swarm-run-row
                [run]="r"
                [nowMs]="estate.nowMs()"
                [card]="true"
                [showProject]="false"
                (select)="openRun($event)"
              />
            }
          </div>
        }
      }

      @for (group of estate.projectGroups(); track group.key) {
        @if (group.finished.length > 0) {
          <div
            class="section dim tap"
            (click)="estate.toggleProject(group.key)"
          >
            <span>{{ group.label }}</span>
            <span class="line"></span>
            <small>{{ group.finished.length }}{{ group.totalFinished > group.finished.length ? ' of ' + group.totalFinished : '' }} finished</small>
            <svg class="chev" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              @if (isOpen(group.key)) {
                <path d="M3.5 6L8 10.5L12.5 6" />
              } @else {
                <path d="M6 3.5L10.5 8L6 12.5" />
              }
            </svg>
          </div>

          @if (isOpen(group.key)) {
            <ul [class.rtable]="layout.isDesktop()">
              @if (layout.isDesktop()) {
                <li class="rhead" aria-hidden="true">
                  <span></span>
                  <span>run</span>
                  <span>state</span>
                  <span>finished</span>
                  <span>tokens</span>
                  <span>leaves</span>
                  <span></span>
                </li>
              }
              @for (r of group.finished; track rowKey(r)) {
                <swarm-run-row
                  [run]="r"
                  [nowMs]="estate.nowMs()"
                  [card]="false"
                  [tableRow]="layout.isDesktop()"
                  (select)="openRun($event)"
                />
              }
              @if (canShowAll(group.key, group.totalFinished, group.finished.length)) {
                <li class="row more tap" (click)="estate.expandGroup(group.key)">
                  <span class="rail" aria-hidden="true"></span>
                  <div class="body">
                    <span class="name" style="color: var(--accent); font-size: 13px">Show all {{ group.totalFinished }} finished runs ›</span>
                  </div>
                </li>
              }
            </ul>
          }
        }
      }
    }
  `,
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
