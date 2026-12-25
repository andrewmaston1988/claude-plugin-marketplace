import { Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LayoutService } from '../../core/layout/layout.service';
import { fmtScore, modelLabel } from '../../core/format';
import { FEW_GRADES, FIRST_MODELS, groupModels, scoreScale, skillRows } from '../../core/scores/scores';
import { ProviderLogoComponent } from '../../ui/provider-logo.component';
import { modelScores, orEmpty } from './model-scores';
import { ModelsHeadComponent } from './models-head.component';
import { NoGradesComponent } from './no-grades.component';

const TOP = 3;

@Component({
  selector: 'swarm-skills-page',
  imports: [RouterLink, ModelsHeadComponent, NoGradesComponent, ProviderLogoComponent],
  templateUrl: './skills.page.html',
  styleUrl: './skills.page.scss',
})
export class SkillsPage {
  readonly layout = inject(LayoutService);
  readonly domain = input('', { transform: orEmpty });
  readonly scores = modelScores(this.domain);
  readonly all = signal(false);
  readonly few = FEW_GRADES;
  readonly query = computed(() => (this.domain() ? { domain: this.domain() } : null));

  readonly models = computed(() => {
    const { ranked, few } = groupModels(this.scores.perf()?.overall ?? []);
    return [...ranked, ...few];
  });
  private readonly skillData = computed(() => skillRows(this.scores.perf()?.report ?? [], this.models()));

  /** For the wide table: a row for each model, a cell for each skill. */
  readonly table = computed(() => {
    const skills = this.skillData();
    const [low, high] = scoreScale(skills.flatMap((skill) => [...skill.cells.values()].map((cell) => cell.weighted)));
    return this.models().map(({ model, providers }) => ({
      model,
      providers,
      label: modelLabel(model),
      link: ['/perf/model', model],
      cells: skills.map(({ id, cells, best }) => {
        const cell = cells.get(model);
        return {
          id,
          text: fmtScore(cell?.weighted),
          tint: cell ? `${Math.round(6 + (44 * (cell.weighted! - low)) / (high - low))}%` : null,
          best: best === model,
          few: !!cell?.provisional,
          title: cell ? `${cell.n} ${cell.n === 1 ? 'grade' : 'grades'}` : 'No grades',
        };
      }),
    }));
  });
  readonly shown = computed(() => (this.all() ? this.table() : this.table().slice(0, FIRST_MODELS)));

  /** For a phone: the best few of each skill. */
  readonly skills = computed(() => {
    const providers = new Map(this.models().map((m) => [m.model, m.providers]));
    return this.skillData().map(({ id, name, top }) => ({
      id,
      name,
      link: ['/perf/aspect', id],
      top: top.slice(0, TOP).map((cell) => ({ model: cell.model, label: modelLabel(cell.model), link: ['/perf/model', cell.model], providers: providers.get(cell.model), score: fmtScore(cell.weighted) })),
    }));
  });
}
