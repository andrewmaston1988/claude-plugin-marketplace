import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RunSummary } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { EstateState } from '../../state/estate.state';
import { RunsPage } from './runs.page';

const at = (h: number, m = 0, day = 17) => new Date(2026, 11, day, h, m).getTime();
const NOW = at(13, 30);

const run = (over: Partial<RunSummary>): RunSummary => ({
  project: 'demo', name: 'sweep-1', active: false, startedMs: at(12), mtimeMs: at(12, 30), finishedMs: at(12, 30), byState: { ok: 3 }, leaves: 3, rootLabel: 'output', ...over,
});

describe('RunsPage', () => {
  const desktop = signal(true);
  let estate: EstateState;
  let page: ComponentFixture<RunsPage>;

  beforeEach(() => {
    desktop.set(true);
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting(), { provide: LayoutService, useValue: { isDesktop: desktop } }],
    });
    estate = TestBed.inject(EstateState);
    estate.nowMs.set(NOW);
    page = TestBed.createComponent(RunsPage);
  });

  const all = (css: string) => [...page.nativeElement.querySelectorAll(css)] as HTMLElement[];
  const textOf = (el: Element | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const text = () => textOf(page.nativeElement);
  const show = (runs: RunSummary[], open = false) => {
    estate.loading.set(false);
    estate.runs.set(runs);
    page.detectChanges();
    if (open) {
      all('button.project')[0].click();
      page.detectChanges();
    }
  };
  /** Name, agents, ended, took and tokens of each listed run. */
  const rows = () => all('tbody tr').map((tr) => [...tr.children].map(textOf));

  it('lists live runs open and projects closed', () => {
    show([run({ name: 'live-one-1', active: true, finishedMs: null, startedMs: at(13, 20), byState: { running: 2, ok: 1 } }), run({})]);
    expect(textOf(all('swarm-live-run')[0])).toContain('Live one');
    expect(textOf(all('swarm-live-run')[0])).toContain('2 working, 1 done');
    expect(textOf(all('swarm-live-run')[0])).toContain('10m');
    expect(all('button.project')[0].getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toEqual([]);

    all('button.project')[0].click();
    page.detectChanges();
    expect(all('button.project')[0].getAttribute('aria-expanded')).toBe('true');
    expect(rows()).toHaveLength(1);
  });

  it('asks for the rest of one project with "Show all"', () => {
    const expand = vi.spyOn(estate, 'expandGroup');
    estate.finishedTotals.set({ demo: 265 });
    show([run({})], true);
    const more = all('.btn-line')[0];
    expect(textOf(more)).toBe('Show all 265');
    more.click();
    expect(expand).toHaveBeenCalledWith('demo');
  });

  it('beats only the logos of providers at work', () => {
    show([run({ active: true, finishedMs: null, byState: { running: 1 }, providers: ['claude', 'ollama'], providersRunning: ['ollama'] })]);
    expect(all('.pchip').map((c) => [textOf(c), c.classList.contains('pulse')])).toEqual([['claude', false], ['ollama', true]]);
  });

  it('tells two runs of the same name apart by folder', () => {
    show([run({}), run({ rootLabel: 'runs' })], true);
    expect(rows().map((r) => r[0].includes('in the runs folder'))).toEqual([false, true]);
  });

  it.each([true, false])('links to the digest, or to the report of a run without one (table: %s)', (table) => {
    desktop.set(table);
    show([run({ name: 'both-1', hasDigest: true, hasReport: true }), run({ name: 'report-1', hasReport: true }), run({ name: 'without-1' })], true);
    expect(all('.doc').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Digest', '/run/demo/both-1/digest'], ['Report', '/run/demo/report-1/report']]);
  });

  it('gives the end time of a stopped and of a cut-off run', () => {
    show([
      run({ name: 'a-1', stopped: true, stoppedMs: at(12, 5), finishedMs: null }),
      run({ name: 'b-1', aborted: true, abortedMs: at(19, 6, 16), finishedMs: null }),
    ], true);
    expect(rows().map((r) => r[2])).toEqual(['Stopped by hand, 12:05', 'Cut off: swarm stopped running, Wed 19:06']);
  });

  it('says when a run without an end was last seen', () => {
    show([run({ finishedMs: null, mtimeMs: at(13, 5) })], true);
    expect(rows()[0][2]).toBe('Finished. Last sign of life 13:05');
  });

  it('shows how long a stopped run took, and a dash without an end', () => {
    show([run({ name: 'a-1', stopped: true, stoppedMs: at(12, 45), finishedMs: null }), run({ name: 'b-1', finishedMs: null })], true);
    expect(rows().map((r) => r[3])).toEqual(['45m', '–']);
  });

  it('takes the run that ended last, not the one written to last', () => {
    show([
      run({ name: 'touched-later-1', finishedMs: at(9), mtimeMs: at(13, 20), byState: { failed: 1 } }),
      run({ name: 'ended-later-1', finishedMs: at(11), mtimeMs: at(11) }),
    ]);
    expect(textOf(all('button.project .last')[0])).toBe('Finished, 11:00');
  });

  it('gives each run two lines on a phone', () => {
    desktop.set(false);
    show([run({ byState: { ok: 2, failed: 1 } })], true);
    expect(all('table')).toEqual([]);
    expect(textOf(all('swarm-run-line .sub')[0])).toBe('Finished with failures, 12:30 3 agents');
  });

  it('shows shapes while loading, a way to start when there are no runs, and a retry when loading failed', () => {
    page.detectChanges();
    expect(all('swarm-skeleton')).toHaveLength(1);
    show([]);
    expect(text()).toContain('No runs yet');
    const refresh = vi.spyOn(estate, 'refresh');
    estate.error.set('The dashboard did not answer.');
    page.detectChanges();
    expect(text()).toContain('The dashboard did not answer.');
    all('button')[0].click();
    expect(refresh).toHaveBeenCalled();
  });
});
