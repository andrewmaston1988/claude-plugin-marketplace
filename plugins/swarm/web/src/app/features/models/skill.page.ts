import { Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FEW_GRADES, aspectName, groupModels, scoreScale } from '../../core/scores/scores';
import { NoticeComponent } from '../../ui/notice.component';
import { modelScores, orEmpty } from './model-scores';
import { ModelsHeadComponent } from './models-head.component';
import { RankGroupsComponent } from './rank-groups.component';
import { RankListComponent } from './rank-list.component';

/** The ranking for one skill. */
@Component({
  selector: 'swarm-skill-page',
  imports: [RouterLink, ModelsHeadComponent, NoticeComponent, RankGroupsComponent, RankListComponent],
  templateUrl: './skill.page.html',
})
export class SkillPage {
  readonly few = FEW_GRADES;
  readonly aspect = input.required<string>();
  readonly domain = input('', { transform: orEmpty });
  readonly scores = modelScores(this.domain);
  readonly query = computed(() => (this.domain() ? { domain: this.domain() } : null));
  readonly name = computed(() => aspectName(this.aspect()));
  readonly known = computed(() => this.scores.perf()?.aspects?.includes(this.aspect()));

  readonly groups = computed(() => {
    const perf = this.scores.perf();
    const models = new Map((perf?.overall ?? []).map((row) => [row.model, row]));
    const cells = perf?.report?.find((skill) => skill.aspect === this.aspect())?.cells ?? [];
    const rows = cells
      .filter((cell) => cell.n > 0 && cell.weighted != null)
      .sort((a, b) => b.weighted! - a.weighted!)
      .map(({ model, n, weighted, provisional }) => ({ model, n, provisional, combined: weighted, providers: models.get(model)?.providers, supersededBy: models.get(model)?.supersededBy }));
    return groupModels(rows);
  });
  readonly scale = computed(() => scoreScale(Object.values(this.groups()).flat().map((row) => row.combined)));
}
