import { inject } from '@angular/core';
import { CanActivateFn, RedirectCommand, ResolveFn, Router, Routes } from '@angular/router';
import { runTitle } from './core/names';
import { CostPage } from './features/cost/cost.page';
import { DocViewPage } from './features/doc-view/doc-view.page';
import { LeafDetailPage } from './features/leaf-detail/leaf-detail.page';
import { ModelPage } from './features/models/model.page';
import { RankingPage } from './features/models/ranking.page';
import { SkillPage } from './features/models/skill.page';
import { SkillsPage } from './features/models/skills.page';
import { TrustPage } from './features/models/trust.page';
import { OverviewPage } from './features/overview/overview.page';
import { RunDetailPage } from './features/run-detail/run-detail.page';
import { RunsPage } from './features/runs/runs.page';
import { UsagePage } from './features/usage/usage.page';

/** A template can hang the tab, so opening or reloading the dashboard never starts on one. */
export const notFirstOnTemplate: CanActivateFn = (route, { url }) => {
  const router = inject(Router);
  if (router.navigated || !route.queryParamMap.has('view')) return true;
  const target = router.parseUrl(url);
  delete target.queryParams['view'];
  return new RedirectCommand(target, { replaceUrl: true });
};

/** The menu entry a page belongs to, and the name the polling rules know it by. */
export interface ScreenData {
  tab: 'overview' | 'runs' | 'perf' | 'cost' | 'usage';
  screen: 'overview' | 'runs' | 'run' | 'leaf' | 'digest' | 'report' | 'perf' | 'cost' | 'usage';
}

const at = (tab: ScreenData['tab'], screen: ScreenData['screen'] = tab as ScreenData['screen']): ScreenData => ({ tab, screen });
const runName: ResolveFn<string> = (route) => runTitle(route.paramMap.get('name') ?? '');

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'overview' },
  { path: 'overview', title: 'Overview', component: OverviewPage, data: at('overview') },
  { path: 'runs', title: 'Runs', component: RunsPage, data: at('runs') },
  { path: 'run/:project/:name', title: runName, component: RunDetailPage, canActivate: [notFirstOnTemplate], data: at('runs', 'run') },
  { path: 'run/:project/:name/leaf/:id', title: runName, component: LeafDetailPage, data: at('runs', 'leaf') },
  { path: 'run/:project/:name/node/:id', redirectTo: 'run/:project/:name' },
  { path: 'run/:project/:name/digest', title: runName, component: DocViewPage, data: { ...at('runs', 'digest'), kind: 'digest' } },
  { path: 'run/:project/:name/report', title: runName, component: DocViewPage, data: { ...at('runs', 'report'), kind: 'report' } },
  { path: 'perf', title: 'Models', component: RankingPage, data: at('perf') },
  { path: 'perf/coverage', title: 'Models', component: SkillsPage, data: at('perf') },
  { path: 'perf/reliability', title: 'Models', component: TrustPage, data: at('perf') },
  { path: 'perf/leaders', redirectTo: 'perf/coverage' },
  { path: 'perf/aspect/:aspect', title: 'Models', component: SkillPage, data: at('perf') },
  { path: 'perf/model/:model', title: 'Models', component: ModelPage, data: at('perf') },
  { path: 'perf/cost', redirectTo: 'cost', pathMatch: 'full' },
  { path: 'cost', title: 'Cost', component: CostPage, data: at('cost') },
  { path: 'cost/:provider', title: 'Cost', component: CostPage, data: at('cost') },
  { path: 'usage', title: 'Allowance', component: UsagePage, data: at('usage') },
  { path: 'usage/:window', title: 'Allowance', component: UsagePage, data: at('usage') },
  { path: '**', redirectTo: 'overview' },
];
