import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import { TaskRow } from '../core/api/models';
import { StateFilter, filterOf } from '../core/live/agent-state';
import { SegSwitcherComponent } from './seg-switcher.component';

const LABELS: Record<StateFilter, string> = {
  all: 'All',
  failed: 'Failed',
  blocked: 'Blocked',
  working: 'Working',
  waiting: 'Waiting',
  done: 'Done',
};

@Component({
  selector: 'swarm-tree-tools',
  standalone: true,
  imports: [SegSwitcherComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tree-tools.component.html',
  styleUrl: './tree-tools.component.scss',
})
export class TreeToolsComponent {
  readonly tasks = input.required<readonly TaskRow[]>();
  readonly filter = model<StateFilter>('all');
  readonly find = model('');

  readonly choices = computed(() => {
    const counts = new Map<StateFilter, number>([['all', this.tasks().length]]);
    for (const t of this.tasks()) counts.set(filterOf(t), (counts.get(filterOf(t)) ?? 0) + 1);
    return (Object.keys(LABELS) as StateFilter[])
      .filter((id) => counts.has(id) || id === this.filter())
      .map((id) => ({ value: id, label: `${LABELS[id]} ${counts.get(id) ?? 0}` }));
  });
  readonly active = computed(() => this.choices().findIndex((c) => c.value === this.filter()));

  pick(value: string): void {
    this.filter.set(value as StateFilter);
  }
}
