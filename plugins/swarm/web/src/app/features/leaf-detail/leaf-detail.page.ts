import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { runTitle } from '../../core/names';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { AgentViewComponent } from '../../ui/agent-view.component';
import { SkeletonComponent } from '../../ui/skeleton.component';

@Component({
  selector: 'swarm-leaf-detail-page',
  standalone: true,
  imports: [SkeletonComponent, RouterLink, AgentViewComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './leaf-detail.page.html',
  styleUrl: './leaf-detail.page.scss',
})
export class LeafDetailPage implements OnDestroy {
  readonly runTitle = runTitle;
  readonly detail = inject(RunDetailState);
  readonly estate = inject(EstateState);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.paramMap);
  private readonly query = toSignal(this.route.queryParamMap);

  readonly project = computed(() => this.params()?.get('project') ?? '');
  readonly runName = computed(() => this.params()?.get('name') ?? '');
  readonly agentId = computed(() => this.params()?.get('id') ?? '');

  /** Back to the view of the run this agent was opened from. */
  readonly backParams = computed(() => ({ agent: this.agentId(), view: this.query()?.get('view') ?? null }));

  constructor() {
    effect(() => {
      if (this.project() && this.runName()) this.detail.watch(this.project(), this.runName());
    });
  }

  ngOnDestroy(): void {
    this.detail.stop();
  }
}
