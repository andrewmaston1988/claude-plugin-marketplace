import { Component, input } from '@angular/core';
import { FEW_GRADES } from '../../core/scores/scores';
import { RankListComponent, RankRow } from './rank-list.component';

/** The models that have a score but no fair place, in lists that start closed. */
@Component({
  selector: 'swarm-rank-groups',
  imports: [RankListComponent],
  template: `
    @if (groups().few.length) {
      <details class="panel fold">
        <summary><h2>Few grades</h2>&ngsp;<span>{{ groups().few.length }}</span></summary>
        <p>Fewer than {{ few }} grades, so the score can still move a lot.</p>
        <swarm-rank-list [rows]="groups().few" [scale]="scale()" [skills]="skills()" [domain]="domain()" [gradesHint]="gradesHint()" />
      </details>
    }
    @if (groups().replaced.length) {
      <details class="panel fold">
        <summary><h2>Replaced by a newer version</h2>&ngsp;<span>{{ groups().replaced.length }}</span></summary>
        <swarm-rank-list [rows]="groups().replaced" [scale]="scale()" [skills]="skills()" [domain]="domain()" [gradesHint]="gradesHint()" />
      </details>
    }
  `,
})
export class RankGroupsComponent {
  readonly few = FEW_GRADES;
  readonly groups = input.required<{ few: readonly RankRow[]; replaced: readonly RankRow[] }>();
  readonly scale = input.required<readonly [number, number]>();
  readonly skills = input<readonly { id: string; name: string }[]>([]);
  readonly domain = input('');
  readonly gradesHint = input.required<string>();
}
