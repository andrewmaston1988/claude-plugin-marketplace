import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject, input, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { runTitle } from '../../core/names';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { AgentViewComponent } from '../../ui/agent-view.component';
import { BackLinkComponent } from '../../ui/back-link.component';
import { SkeletonComponent } from '../../ui/skeleton.component';

@Component({
  selector: 'swarm-leaf-detail-page',
  standalone: true,
  imports: [BackLinkComponent, SkeletonComponent, RouterLink, AgentViewComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './leaf-detail.page.html',
  styleUrl: './leaf-detail.page.scss',
})
export class LeafDetailPage implements OnDestroy {
  /** From the address. */
  readonly project = input.required<string>();
  readonly name = input.required<string>();
  readonly id = input.required<string>();
  readonly view = input<string>();

  readonly runTitle = runTitle;
  readonly detail = inject(RunDetailState);
  readonly estate = inject(EstateState);
  /** Back to the view of the run this agent was opened from. */
  readonly backParams = computed(() => ({ agent: this.id(), view: this.view() ?? null }));

  constructor() {
    effect(() => {
      const project = this.project();
      const name = this.name();
      untracked(() => this.detail.watch(project, name));
    });
  }

  ngOnDestroy(): void {
    this.detail.stop();
  }
}
