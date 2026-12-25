import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { routes } from '../../app.routes';
import { PerfResponse } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { EstateState } from '../../state/estate.state';

const scores = (over: Partial<PerfResponse> = {}): PerfResponse => ({
  grading: true,
  aspects: ['depth', 'code'],
  universals: ['depth'],
  domains: ['rust', 'web'],
  overall: [
    { model: 'top', providers: ['claude', 'cursor'], n: 60, combined: 9, wtds: { depth: 8.5 } },
    { model: 'thin', providers: ['codex'], n: 2, combined: 8.5, provisional: true },
    { model: 'old', providers: ['ollama'], n: 90, combined: 8.2, supersededBy: 'fresh:cloud' },
    { model: 'fresh:cloud', providers: ['ollama'], n: 40, combined: 8 },
    { model: 'bare', providers: ['ollama'], n: 0 },
  ],
  report: [
    { aspect: 'depth', cells: [{ model: 'old', n: 90, weighted: 9.4 }, { model: 'top', n: 60, weighted: 8.5 }, { model: 'fresh:cloud', n: 40, weighted: 8.7 }] },
    { aspect: 'code', cells: [{ model: 'top', n: 12, weighted: 7.5 }] },
  ],
  views: {
    reliability: [
      { model: 'fresh:cloud', providers: ['ollama'], total: 40, infra: 3, byOutcome: { completed: 30, wrong: 10, quota: 3 } },
      { model: 'top', providers: ['claude'], total: 60, infra: 0, byOutcome: { completed: 60 } },
      { model: 'bare', providers: ['ollama'], total: 0, infra: 2, byOutcome: { quota: 2 } },
    ],
    cost: { sections: [{ provider: 'claude', best: { model: 'top', multiplier: 3 }, rows: [] }, { provider: 'cursor', best: { model: 'top', multiplier: 9 }, rows: [] }] } as never,
  },
  ...over,
});

describe('Models screens', () => {
  const desktop = signal(true);
  let http: HttpTestingController;
  let harness: RouterTestingHarness;

  beforeEach(async () => {
    localStorage.clear();
    desktop.set(true);
    TestBed.configureTestingModule({
      providers: [provideRouter(routes, withComponentInputBinding()), provideHttpClient(), provideHttpClientTesting(), { provide: LayoutService, useValue: { isDesktop: desktop } }],
    });
    http = TestBed.inject(HttpTestingController);
    harness = await RouterTestingHarness.create();
  });

  const all = (css: string) => [...harness.routeNativeElement!.parentElement!.querySelectorAll(css)] as HTMLElement[];
  const textOf = (el: Element | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const text = () => textOf(harness.routeNativeElement!);
  const answer = (url: string, body: PerfResponse) => {
    http.expectOne(url).flush(body);
    harness.detectChanges();
  };
  const open = async (url: string, body = scores()) => {
    await harness.navigateByUrl(url);
    answer('/api/perf', body);
  };
  const go = async (el: HTMLElement) => {
    el.click();
    await harness.fixture.whenStable();
    harness.detectChanges();
  };
  const names = (css: string) => all(css + ' .name').map(textOf);

  it('puts models with few grades under their own heading, with their number', async () => {
    await open('/perf');
    expect(names('section')).toEqual(['top', 'fresh']);
    expect(all('section td.place').map(textOf)).toEqual(['1', '3']);
    expect(all('details').map((d) => [textOf(d.querySelector('summary')!), (d as HTMLDetailsElement).open])).toEqual([['Few grades 1', false], ['Replaced by a newer version 1', false], ['Not graded 1', false]]);
    expect(textOf(all('details')[0].querySelector('td.place')!)).toBe('2');
    expect(textOf(all('details')[1])).toContain('Replaced by fresh');
  });

  it('keeps a model with no score out of the ranking', async () => {
    await open('/perf');
    expect(names('table')).not.toContain('bare');
    expect(textOf(all('details')[2])).toContain('bare');
  });

  it('names the provider a model is best value on, and shows no price, for a model two providers run', async () => {
    await open('/perf');
    expect(all('.sub.best').map(textOf)).toEqual(['Best value on Claude and Cursor']);
    expect(text()).not.toMatch(/[39]×/);
  });

  it('shows the first 15 and the rest when asked', async () => {
    const overall = Array.from({ length: 17 }, (_, i) => ({ model: `m${i}`, n: 9, combined: 9 - i / 10 }));
    await open('/perf', scores({ overall }));
    expect(names('section')).toHaveLength(15);
    await go(all('section .more')[0]);
    expect(names('section')).toHaveLength(17);
  });

  it('marks no best value while one kind of work is chosen', async () => {
    await harness.navigateByUrl('/perf?domain=rust');
    answer('/api/perf?domain=rust', scores());
    expect(names('section')).toEqual(['top', 'fresh']);
    expect(all('.sub.best')).toEqual([]);
  });

  it('shows a dash for a skill a model has no grade in, and names the best for a screen reader', async () => {
    await open('/perf/coverage');
    const cells = all('tbody tr').map((row) => [...row.querySelectorAll('td')].map(textOf));
    expect(cells).toEqual([['8.50', '7.50 best'], ['8.70 best', '–'], ['–', '–']]);
  });

  it('lists the best models of each skill on a phone', async () => {
    desktop.set(false);
    await open('/perf/coverage');
    expect(all('.skill').map(textOf)).toEqual(['Depthfresh8.70top8.50', 'Reading codetop7.50']);
  });

  it('ranks one skill alone, and says when there is no such skill', async () => {
    await open('/perf/aspect/depth');
    expect(names('section')).toEqual(['fresh', 'top']);
    expect(textOf(all('details')[0])).toContain('old');
    expect(new Set(all('.grades').map((th) => th.title))).toEqual(new Set(['Grades in this skill']));
    await harness.navigateByUrl('/perf/aspect/luck');
    harness.detectChanges();
    expect(text()).toContain('There is no skill called that');
  });

  it('puts the least trusted first and says what is not their fault', async () => {
    await open('/perf/reliability');
    expect(all('section li').map(textOf)).toEqual(['fresh25% 10 wrong, of 40 Not its fault: 3 lost to limits and faults', 'top0% Nothing went wrong, of 60']);
    expect(all('swarm-meter i').map((bar) => bar.style.width)).toEqual(['83.3333%', '0%']);
    expect(textOf(all('details')[0])).toContain('No work to judge');
  });

  it('says to choose another kind of work only when one is chosen', async () => {
    const none = scores({ overall: [], report: [], views: { reliability: [], cost: { sections: [] } } as never });
    for (const page of ['/perf', '/perf/coverage', '/perf/reliability']) {
      await harness.navigateByUrl(page);
      http.match('/api/perf').forEach((r) => r.flush(none));
      harness.detectChanges();
      expect(text(), page).toContain('Grade a finished run with');
      expect(text(), page).not.toContain('Choose another kind');
      await harness.navigateByUrl(`${page}?domain=rust`);
      http.match('/api/perf?domain=rust').forEach((r) => r.flush(none));
      harness.detectChanges();
      expect(text(), page).toContain('Choose another kind of work above, or grade a finished run with');
    }
  });

  it('keeps the kind of work between tabs', async () => {
    await harness.navigateByUrl('/perf?domain=web');
    answer('/api/perf?domain=web', scores());
    await go(all('.seg a')[2]);
    expect(TestBed.inject(Router).url).toBe('/perf/reliability?domain=web');
    expect(all('section li')).toHaveLength(2);
    expect((all('select')[0] as HTMLSelectElement).value).toBe('web');
  });

  it('shows no old numbers while another kind of work loads', async () => {
    await open('/perf');
    const pick = all('select')[0] as HTMLSelectElement;
    pick.value = 'rust';
    pick.dispatchEvent(new Event('change'));
    await harness.fixture.whenStable();
    harness.detectChanges();
    expect(all('table')).toEqual([]);
    expect(all('swarm-skeleton')).toHaveLength(1);
    http.expectOne('/api/perf?domain=rust').flush('', { status: 500, statusText: 'no' });
    harness.detectChanges();
    expect(text()).toContain('Could not load the scores');
    all('swarm-notice button')[0].click();
    answer('/api/perf?domain=rust', scores());
    expect(names('section')).toEqual(['top', 'fresh']);
  });

  const model = (over: Partial<PerfResponse> = {}) => {
    const row = (name: string, provider: string, multiplier: number, weighted: number | null) => ({ provider, model: name, value: null, multiplier, coins: 2, weighted, n: 30, provisional: false, unmeasured: false, onFrontier: true, measuredRequests: null, evidence: null });
    const section = (provider: string, rows: ReturnType<typeof row>[]) => ({ provider, hasGraded: true, allUnmeasured: false, best: null, rows });
    const base = scores();
    return { ...base, views: { ...base.views, cost: { sections: [section('claude', [row('top', 'claude', 3, 9)]), section('cursor', [row('top', 'cursor', 9, 9), row('other', 'cursor', 1, 7)]), section('ollama', [row('fresh', 'ollama', 2, null)])] } }, ...over };
  };

  it('shows one model with its place, skills, cost and work', async () => {
    await open('/perf/model/top', model());
    expect(textOf(all('h1')[0])).toBe('top');
    expect(textOf(all('.facts')[0])).toBe('Score 9.00 Place 1 Grades 60 Cost 3×');
    expect(all('.columns section:first-child li').slice(0, 2).map(textOf)).toEqual(['Depth8.5060 grades', 'Reading code7.50 the best12 grades']);
    expect(text()).toContain('Nothing went wrong, of 60');
  });

  it('switches the provider of a model that several run', async () => {
    await open('/perf/model/top', model());
    expect(all('.plot button')).toHaveLength(1);
    await go(all('.seg a')[1]);
    expect(TestBed.inject(Router).url).toBe('/perf/model/top?provider=cursor');
    expect(all('.plot button')).toHaveLength(2);
    expect(textOf(all('.facts')[0])).toContain('Cost 9×');
  });

  it('says which model replaced this one', async () => {
    await open('/perf/model/old', model());
    expect(text()).toContain('Replaced by fresh, so it has no place in the ranking.');
    expect(textOf(all('.columns li')[0])).toBe('Depth9.4090 grades');
  });

  it('finds the cost of a cloud model listed without its suffix, and says when no score stands beside it', async () => {
    await open('/perf/model/fresh:cloud', model());
    expect(textOf(all('.facts')[0])).toContain('Cost 2×');
    expect(text()).toContain('This model has a cost but no score beside it');
  });

  it('says that cost covers every kind of work when one is chosen', async () => {
    await harness.navigateByUrl('/perf/model/top?domain=rust');
    answer('/api/perf?domain=rust', model());
    expect(text()).toContain('Cost and its scores cover every kind of work.');
  });

  it('has words for a model nobody knows', async () => {
    await open('/perf/model/nobody', model());
    expect(text()).toContain('Nothing is known about this model');
    expect(all('.columns')).toEqual([]);
  });

  it('says how to switch scores on', async () => {
    TestBed.inject(EstateState).grading.set(false);
    for (const url of ['/perf', '/perf/coverage', '/perf/aspect/depth', '/perf/reliability', '/perf/model/top']) {
      await harness.navigateByUrl(url);
      harness.detectChanges();
      expect(text()).toContain('Scores are switched off');
      expect(all('select, swarm-skeleton, table')).toEqual([]);
    }
  });
});
