import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunSummary } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { OverviewPage } from './overview.page';

const at = (h: number, day = 17) => new Date(2026, 11, day, h).getTime();

const live = (name: string, startedMs: number): RunSummary => ({ project: 'demo', name, active: true, startedMs, mtimeMs: at(13), byState: { running: 1 }, leaves: 1 });
const over = (name: string, end: Partial<RunSummary>): RunSummary => ({ project: 'demo', name, active: false, startedMs: at(1, 10), mtimeMs: at(13), byState: { ok: 1 }, leaves: 1, ...end });

describe('OverviewPage', () => {
  const desktop = signal(true);
  let estate: EstateState;
  let analytics: AnalyticsState;
  let http: HttpTestingController;
  let page: ComponentFixture<OverviewPage>;

  beforeEach(() => {
    localStorage.clear();
    desktop.set(true);
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting(), { provide: LayoutService, useValue: { isDesktop: desktop } }],
    });
    estate = TestBed.inject(EstateState);
    analytics = TestBed.inject(AnalyticsState);
    http = TestBed.inject(HttpTestingController);
    estate.nowMs.set(at(14));
    estate.loading.set(false);
    page = TestBed.createComponent(OverviewPage);
  });

  afterEach(() => {
    page.destroy();
    localStorage.clear();
  });

  const all = (css: string) => [...page.nativeElement.querySelectorAll(css)] as HTMLElement[];
  const textOf = (el: Element | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const text = () => textOf(page.nativeElement);
  const show = (runs: RunSummary[]) => {
    estate.runs.set(runs);
    page.detectChanges();
  };
  const heads = () => all('swarm-live-run h2 button');
  /** Names of the live runs, the open one marked. */
  const runs = () => heads().map((b) => textOf(b) + (b.getAttribute('aria-expanded') === 'true' ? ' (open)' : ''));

  it('opens the newest live run, and keeps the one opened by hand', () => {
    show([live('old', at(10)), live('new', at(12))]);
    expect(runs()).toEqual(['New (open)', 'Old']);
    http.expectOne('/api/runs/demo/new');

    heads()[1].click();
    show([live('newest', at(13)), live('new', at(12)), live('old', at(10))]);
    expect(runs()).toEqual(['Newest', 'New', 'Old (open)']);
    http.expectOne('/api/runs/demo/old');
  });

  it('opens the next live run when the open one ends', () => {
    show([live('new', at(12)), live('old', at(10))]);
    show([live('old', at(10)), over('new', { finishedMs: at(13) })]);
    expect(runs()).toEqual(['Old (open)']);
    expect(all('swarm-run-line .run').map(textOf)).toEqual(['New']);
  });

  it('a run closed by hand stays closed on the next update', () => {
    show([live('new', at(12))]);
    heads()[0].click();
    show([live('newer', at(13)), live('new', at(12))]);
    expect(runs()).toEqual(['Newer', 'New']);
    show([]);
    show([live('later', at(14))]);
    expect(runs()).toEqual(['Later (open)']);
  });

  it("never shows one run's agents under another's name", () => {
    show([live('new', at(12)), live('old', at(10))]);
    http.expectOne('/api/runs/demo/new').flush({ project: 'demo', name: 'new', startedMs: at(12), tasks: [{ id: 'build-it', state: 'running' }] });
    page.detectChanges();
    expect(textOf(all('swarm-run-tree')[0])).toContain('Build it');
    heads()[1].click();
    page.detectChanges();
    expect(all('swarm-run-tree')).toEqual([]);
    expect(all('.agents swarm-skeleton')).toHaveLength(1);
  });

  it('counts a run stopped today as ended today, and not one that was only written to today', () => {
    show([over('stopped-now', { stopped: true, stoppedMs: at(9) }), over('touched', { finishedMs: at(9, 15) }), over('unknown', { finishedMs: null })]);
    expect(text()).toContain('Ended today');
    expect(text()).toContain('Nothing is running now.');
    expect(all('swarm-run-line .run').map(textOf)).toEqual(['Stopped now']);
  });

  it('shows the latest runs when none ended today, the last to end first', () => {
    show([over('unknown', { finishedMs: null }), over('older', { finishedMs: at(9, 14) }), over('newer', { finishedMs: at(9, 15) })]);
    expect(text()).toContain('Latest runs');
    expect(all('swarm-run-line .run').map(textOf)).toEqual(['Newer', 'Older', 'Unknown']);
  });

  it('puts the provider with least left first', () => {
    analytics.usage.set({ usages: [{ provider: 'claude', state: 'ok', limits: [{ kind: 'weekly', percent: 20 }] }, { provider: 'codex', state: 'ok', limits: [{ kind: 'weekly', percent: 95 }] }] });
    show([]);
    expect(all('.limit').map(textOf)).toEqual(['codex5%', 'claude80%']);
  });

  it('says so when no provider has answered, instead of loading for ever', () => {
    show([]);
    expect(all('swarm-skeleton').length).toBe(1);
    analytics.usage.set({ usages: [] });
    page.detectChanges();
    expect(all('swarm-skeleton').length).toBe(0);
    expect(text()).toContain('No provider has answered yet');
  });

  it('leaves out best value when grading is off', () => {
    analytics.cost.set({ sections: [{ provider: 'ollama', best: { model: 'glm:cloud', weighted: 8, multiplier: 1, coins: 2, scorePctOfLead: 95, claim: "95% of max:cloud's score" }, rows: [] }] } as never);
    show([]);
    expect(textOf(all('.value')[0])).toContain("95% of max's score");
    estate.grading.set(false);
    page.detectChanges();
    expect(all('.value')).toEqual([]);
  });

  it('puts what is left between the live runs and the ended ones on a phone', () => {
    desktop.set(false);
    analytics.usage.set({ usages: [] });
    show([live('new', at(12)), over('done', { finishedMs: at(9) })]);
    expect(all('h2').map(textOf)).toEqual(['New', 'Allowance left this week', 'Ended today']);
  });
});
