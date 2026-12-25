import { inject } from '@angular/core';
import { CanActivateFn, RedirectCommand, Router, Routes } from '@angular/router';
import { LayoutService } from './core/layout/layout.service';
import { CostPage } from './features/cost/cost.page';
import { DocViewPage } from './features/doc-view/doc-view.page';
import { LeafDetailPage } from './features/leaf-detail/leaf-detail.page';
import { OverviewPage } from './features/overview/overview.page';
import { PerfPage } from './features/perf/perf.page';
import { RunDetailPage } from './features/run-detail/run-detail.page';
import { RunsPage } from './features/runs/runs.page';
import { UsagePage } from './features/usage/usage.page';

const desktopOverviewGuard: CanActivateFn = () => {
  const layout = inject(LayoutService);
  const router = inject(Router);
  return layout.isDesktop() ? true : router.createUrlTree(['/']);
};

const homeRedirectGuard: CanActivateFn = () => {
  const layout = inject(LayoutService);
  const router = inject(Router);
  return layout.isDesktop() ? router.createUrlTree(['/overview']) : true;
};

/** A template can hang the tab, so opening or reloading the dashboard never starts on one. */
export const notFirstOnTemplate: CanActivateFn = (route, { url }) => {
  const router = inject(Router);
  if (router.navigated || !route.queryParamMap.has('view')) return true;
  const target = router.parseUrl(url);
  delete target.queryParams['view'];
  return new RedirectCommand(target, { replaceUrl: true });
};

export const routes: Routes = [
  { path: '', pathMatch: 'full', component: RunsPage, canActivate: [homeRedirectGuard] },
  { path: 'runs', component: RunsPage },
  { path: 'overview', component: OverviewPage, canActivate: [desktopOverviewGuard] },
  { path: 'run/:project/:name', component: RunDetailPage, canActivate: [notFirstOnTemplate] },
  { path: 'run/:project/:name/leaf/:id', component: LeafDetailPage },
  { path: 'run/:project/:name/node/:id', redirectTo: 'run/:project/:name' },
  { path: 'run/:project/:name/digest', component: DocViewPage, data: { kind: 'digest' } },
  { path: 'run/:project/:name/report', component: DocViewPage, data: { kind: 'report' } },
  { path: 'perf', component: PerfPage, data: { tab: 'rank' } },
  { path: 'perf/coverage', component: PerfPage, data: { tab: 'coverage' } },
  { path: 'perf/reliability', component: PerfPage, data: { tab: 'reliability' } },
  { path: 'perf/leaders', component: PerfPage, data: { tab: 'leaders' } },
  { path: 'perf/aspect/:aspect', component: PerfPage },
  { path: 'perf/model/:model', component: PerfPage },
  { path: 'perf/cost', redirectTo: 'cost', pathMatch: 'full' },
  { path: 'cost', component: CostPage },
  { path: 'cost/:provider', component: CostPage },
  { path: 'usage', component: UsagePage },
  { path: 'usage/:window', component: UsagePage },
  { path: '**', redirectTo: '' },
];
