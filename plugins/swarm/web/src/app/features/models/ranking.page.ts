import { Component, computed, input } from '@angular/core';
import { humanLabel } from '../../core/names';
import { FEW_GRADES, GRADES_HINT, aspectName, groupModels, scoreScale } from '../../core/scores/scores';
import { modelLabel } from '../../core/format';
import { modelScores, orEmpty } from './model-scores';
import { ModelsHeadComponent } from './models-head.component';
import { NoGradesComponent } from './no-grades.component';
import { RankGroupsComponent } from './rank-groups.component';
import { RankListComponent } from './rank-list.component';

@Component({
  selector: 'swarm-ranking-page',
  imports: [ModelsHeadComponent, NoGradesComponent, RankGroupsComponent, RankListComponent],
  templateUrl: './ranking.page.html',
})
export class RankingPage {
  readonly domain = input('', { transform: orEmpty });
  readonly scores = modelScores(this.domain);

  /** The server works value out over every kind of work, so with one kind chosen no model is marked. */
  private readonly bestOn = computed(() => {
    const best = new Map<string, string[]>();
    if (this.domain()) return best;
    for (const { provider, best: row } of this.scores.perf()?.views?.cost?.sections ?? []) {
      if (row) best.set(row.model, [...(best.get(row.model) ?? []), humanLabel(provider)]);
    }
    return best;
  });
  readonly groups = computed(() => {
    const rows = (this.scores.perf()?.overall ?? []).map((row) => {
      const on = this.bestOn().get(row.model);
      return { ...row, tags: on ? [`Best value on ${on.join(' and ')}`] : [] };
    });
    return groupModels(rows);
  });
  readonly scale = computed(() => scoreScale([...this.groups().ranked, ...this.groups().few, ...this.groups().replaced].map((row) => row.combined)));
  readonly ungraded = computed(() => this.groups().ungraded.map((row) => modelLabel(row.model)).join(', '));
  readonly skills = computed(() => (this.scores.perf()?.universals ?? []).map((id) => ({ id, name: aspectName(id) })));
  readonly gradesHint = GRADES_HINT;
  readonly few = FEW_GRADES;
}
