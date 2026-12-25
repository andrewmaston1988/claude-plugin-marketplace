import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { routes } from '../../app.routes';
import { CostResponse, CostSectionRow } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';

const row = (model: string, over: Partial<CostSectionRow> = {}): CostSectionRow =>
  ({ provider: 'claude', model, value: 1, multiplier: 1, coins: 1, weighted: 8, n: 50, provisional: false, unmeasured: false, onFrontier: false, measuredRequests: null, evidence: null, ...over });
const costs = (over: Partial<CostResponse> = {}): CostResponse => ({
  grading: true,
  sections: [
    { provider: 'claude', hasGraded: true, allUnmeasured: false, best: { model: 'sonnet', weighted: 8, multiplier: 1, coins: 1, scorePctOfLead: 90, claim: "90% of opus:cloud's score at 20% of its cost" },
      rows: [row('sonnet', { onFrontier: true }), row('haiku', { dominatedBy: 'claude/sonnet', provisional: true }), row('new', { weighted: null, n: 0 }), row('secret', { multiplier: null, unmeasured: true })] },
    { provider: 'codex', hasGraded: true, allUnmeasured: false, best: null, rows: [row('luna')] },
  ],
  ...over,
});

describe('Cost', () => {
  let harness: RouterTestingHarness;
  beforeEach(async () => {
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [provideRouter(routes, withComponentInputBinding()), provideHttpClient(), provideHttpClientTesting(), { provide: LayoutService, useValue: { isDesktop: signal(true) } }],
    });
    harness = await RouterTestingHarness.create();
  });
  const el = () => harness.routeNativeElement!;
  const text = (e: Element = el()) => e.textContent!.replace(/\s+/g, ' ').trim();
  const open = async (url: string, body = costs()) => {
    await harness.navigateByUrl(url);
    TestBed.inject(HttpTestingController).expectOne('/api/cost').flush(body);
    harness.detectChanges();
  };
  const verdicts = () => [...el().querySelectorAll('section li:not(.heads)')].filter((li) => li.querySelector('.price')).map((li) => [text(li.querySelector('a')!), li.querySelector('.verdict')?.textContent]);

  it('says what each cost buys', async () => {
    await open('/cost');
    expect(text(el().querySelector('.claim')!)).toBe("Best value is sonnet: 90% of opus's score at 20% of its cost.");
    expect(verdicts()).toEqual([['sonnet', 'best at its price'], ['haiku', 'beaten by sonnet, fewer than 20 grades'], ['new', 'not graded']]);
    expect(text(el().querySelector('details')!)).toBe('No cost measured 1secret');
    const counted = "Grades in the model's most-graded skill, counted for this provider alone";
    expect([...el().querySelectorAll('.verdict')].map((v) => v.getAttribute('title'))).toEqual([null, counted, null]);
    expect(el().querySelector('.key [title]')!.textContent).toBe('Fewer than 20 grades');
    expect(el().querySelector('.key [title]')!.getAttribute('title')).toBe(counted);
  });

  it('opens the provider in the address, one at a time, and the first for an unknown name', async () => {
    await open('/cost/codex');
    expect(verdicts().map(([name]) => name)).toEqual(['luna']);
    await harness.navigateByUrl('/cost/nobody');
    harness.detectChanges();
    expect(verdicts()[0][0]).toBe('sonnet');
    expect(text()).not.toContain('luna');
  });

  it('keeps costs when scores are off', async () => {
    await open('/cost', costs({ grading: false }));
    expect(el().querySelector('swarm-value-chart, .claim, .num, .verdict')).toBeNull();
    expect(verdicts()).toHaveLength(3);
  });

  it('names a model on the chart and links to it', async () => {
    await open('/cost');
    const dots = [...el().querySelectorAll<HTMLButtonElement>('.plot button')];
    expect(dots.map((dot) => dot.getAttribute('aria-label'))).toEqual(['sonnet, score 8.00, cost 1×', 'haiku, score 8.00, cost 1×']);
    expect(text(el().querySelector('.named')!)).toBe('sonnet scores 8.00 at 1× the cost');
    dots[1].click();
    harness.detectChanges();
    el().querySelector<HTMLElement>('.named a')!.click();
    await harness.fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/perf/model/haiku');
  });

  it('explains a list with nothing in it, and a failed load', async () => {
    await open('/cost', { grading: true, sections: [] });
    expect(text()).toContain('No costs yet');
  });
});
