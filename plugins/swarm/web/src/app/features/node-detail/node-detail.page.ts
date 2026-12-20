import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Subscription } from 'rxjs';
import { nodeSubgraph } from '../../core/live/graph-layout';
import { EstateState } from '../../state/estate.state';
import { RunDetailState } from '../../state/run-detail.state';
import { RunGraphComponent } from '../../ui/run-graph.component';

@Component({
  selector: 'swarm-node-detail-page',
  standalone: true,
  imports: [RunGraphComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './node-detail.page.html',
})
export class NodeDetailPage implements OnInit, OnDestroy {
  readonly detail = inject(RunDetailState);
  readonly estate = inject(EstateState);
  private readonly route = inject(ActivatedRoute);
  private sub: Subscription | null = null;

  readonly nodeId = signal<string>('');

  readonly subgraph = computed(() => {
    const run = this.detail.run();
    const id = this.nodeId();
    if (!run || !id) return [];
    return nodeSubgraph(run.tasks ?? [], id);
  });

  ngOnInit(): void {
    this.sub = this.route.paramMap.subscribe((params) => {
      const p = params.get('project') ?? '';
      const n = params.get('name') ?? '';
      const id = params.get('id') ?? '';
      this.nodeId.set(id);
      this.detail.watch(p, n);
    });
  }

  ngOnDestroy(): void {
    this.sub?.unsubscribe();
    this.detail.stop();
  }
}
