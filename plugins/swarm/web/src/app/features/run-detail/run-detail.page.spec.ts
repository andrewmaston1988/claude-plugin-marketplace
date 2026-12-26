import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayoutService } from '../../core/layout/layout.service';
import { stubBlobAddress } from '../../testing/blob-address';
import { RunDetailPage } from './run-detail.page';

const task = (id: string, state: string, after: string[] = []) => ({ id, state, after, depth: 0 });

describe('RunDetailPage', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const open = (run: object, { desktop = false, query = {} } = {}) => {
    TestBed.configureTestingModule({
      imports: [RunDetailPage],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: LayoutService, useValue: { isDesktop: signal(desktop) } },
      ],
    });
    const fixture = TestBed.createComponent(RunDetailPage);
    const address = { project: 'demo', name: 'run-1', ...query };
    for (const [key, value] of Object.entries(address)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    const load = (more: object = {}) => {
      fixture.componentInstance.detail.run.set({ project: 'demo', name: 'run-1', startedMs: 1000, tasks: [], ...run, ...more } as never);
      fixture.detectChanges();
    };
    load();
    return { fixture, page: fixture.componentInstance, load, text: () => fixture.nativeElement.textContent as string };
  };

  it('shows the counts, the time taken and the agents', () => {
    const { fixture, text, load } = open({ finishedMs: 5000, tasks: [task('walk-0', 'ok')] });
    expect(text()).toContain('Finished, 1 agent');
    expect(text()).not.toContain('done');
    expect(text()).toContain('Took 4s');
    load({ finishedMs: 5000, tasks: [task('walk-0', 'ok'), { ...task('sum', 'ok'), kind: 'agentless' }] });
    expect(text()).toContain('Finished, 1 agent');
    expect(text()).toContain('Walk 0');
    fixture.destroy();
  });

  it('counts reused agents with done and treats a clean resumed run as finished', () => {
    const { fixture, text, load } = open({ tasks: [task('a', 'running'), { ...task('b', 'skipped'), durationMs: 4000 }] });
    expect(text()).toContain('1 working, 1 done');
    expect(text()).not.toContain('kept');
    load({ finishedMs: 5000, tasks: [task('a', 'ok'), { ...task('b', 'skipped'), durationMs: 4000 }] });
    expect(text()).toContain('Finished, 2 agents');
    fixture.destroy();
  });

  it('says at the top whether the run is running, finished, failed or stopped', () => {
    const { fixture, load } = open({ tasks: [task('a', 'running')] });
    const top = () => [fixture.nativeElement.querySelector('swarm-state-icon').className, fixture.nativeElement.querySelector('.what b').textContent];
    expect(top()).toEqual(['tone-run', 'Running']);
    load({ finishedMs: 5000, tasks: [task('a', 'ok')] });
    expect(top()).toEqual(['tone-done', 'Finished']);
    load({ finishedMs: 5000, tasks: [task('a', 'ok'), task('b', 'failed')] });
    expect(top()).toEqual(['tone-bad', 'Finished with failures']);
    load({ stoppedMs: 5000, tasks: [task('a', 'ok')] });
    expect(top()).toEqual(['tone-bad', 'Stopped by hand']);
    fixture.destroy();
  });

  it('offers the digest and the report only when the run has them', () => {
    const { fixture, text, load } = open({ finishedMs: 5000, tasks: [task('a', 'ok')] });
    expect(text()).not.toContain('Digest');
    expect(text()).not.toContain('Report');
    load({ digestPath: 'd.md', reportPath: 'r.md' });
    expect(text()).toContain('Digest');
    expect(text()).toContain('Report');
    fixture.destroy();
  });

  it('opens the failed agent first on desktop, and keeps it while the run updates', () => {
    const { fixture, page, load } = open({ tasks: [task('a', 'ok'), task('b', 'running'), task('c', 'failed')] }, { desktop: true });
    expect(page.shown()).toBe('c');
    load({ tasks: [task('a', 'failed'), task('b', 'running'), task('c', 'failed')] });
    expect(page.shown()).toBe('c');
    fixture.destroy();
  });

  it('asks the server for the run in the address', () => {
    const { fixture } = open({ tasks: [task('a', 'ok')] });
    TestBed.inject(HttpTestingController).expectOne('/api/runs/demo/run-1');
    fixture.destroy();
  });

  it('opens a real agent first, not the digest that comes last', () => {
    const { fixture, page } = open({ finishedMs: 5000, tasks: [task('a', 'ok'), task('b', 'ok'), { ...task('__digest', 'ok'), kind: 'digest' }] }, { desktop: true });
    expect(page.shown()).toBe('b');
    fixture.destroy();
  });

  it('offers the state slider only when there is more than one state, and the search either way', () => {
    const ten = Array.from({ length: 10 }, (_, i) => task(`a${i}`, 'ok'));
    const { fixture, load } = open({ finishedMs: 5000, tasks: ten });
    const tools = () => ['swarm-seg-switcher', 'input'].map((q) => !!fixture.nativeElement.querySelector(`swarm-tree-tools ${q}`));
    expect(tools()).toEqual([false, true]);
    load({ tasks: [...ten, task('b', 'failed')] });
    expect(tools()).toEqual([true, true]);
    fixture.destroy();
  });

  it('honours an old focus link', () => {
    const { fixture, page } = open({ tasks: [task('a', 'ok'), task('b', 'failed')] }, { desktop: true, query: { focus: 'a' } });
    expect(page.shown()).toBe('a');
    fixture.destroy();
  });

  it('starts with a track folded, and keeps one opened by hand open when the run updates', () => {
    const tasks = [task('walk', 'ok'), task('find-1', 'running', ['walk']), task('find-2', 'pending', ['walk'])];
    const { fixture, page, text, load } = open({ tasks });
    expect(text()).not.toContain('Find 1');
    page.detail.fold('track:walk', true);
    fixture.detectChanges();
    expect(text()).toContain('Find 1');
    load({ tasks: [...tasks] });
    expect(text()).toContain('Find 1');
    fixture.destroy();
  });

  const withTemplate = async (query = {}, desktop = false) => {
    const opened = open({ finishedMs: 5000, tasks: [task('a', 'ok')] }, { desktop, query });
    TestBed.inject(HttpTestingController).expectOne('/api/runs/demo/run-1/template').flush({ title: 'Review', html: '<title>Review</title>', reads: ['a'] });
    await opened.fixture.whenStable();
    const root: HTMLElement = opened.fixture.nativeElement;
    return { ...opened, views: () => [...root.querySelectorAll('.views .seg-label')].map((l) => l.textContent!.trim()), frame: () => root.querySelector('swarm-template-frame') };
  };

  it('offers the page of a run that has one, after Agents, and does not load it until it is picked', async () => {
    const { fixture, views, frame, text } = await withTemplate();
    expect(views()).toEqual(['Agents', 'Review']);
    expect(frame()).toBeNull();
    expect(text()).toContain('A');
    fixture.destroy();
  });

  it('shows no slider for a run without a page', async () => {
    const { fixture } = open({ finishedMs: 5000, tasks: [task('a', 'ok')] }, { query: { view: 'template' } });
    TestBed.inject(HttpTestingController).expectOne('/api/runs/demo/run-1/template').flush('none', { status: 404, statusText: 'Not Found' });
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.views, swarm-template-frame')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('Trying again');
    expect(fixture.nativeElement.querySelector('swarm-run-tree')).not.toBeNull();
    fixture.destroy();
  });

  it('finds the page of a run however long the server was in trouble', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { fixture, text } = open({ finishedMs: 5000, tasks: [task('a', 'ok')] });
    const http = TestBed.inject(HttpTestingController);
    for (let i = 0; i < 5; i++) {
      http.expectOne('/api/runs/demo/run-1/template').flush('down', { status: 500, statusText: 'Down' });
      fixture.detectChanges();
      expect(text()).toContain('Finished, 1 agent');
      expect(text()).toContain("Could not load this run's own page. Trying again.");
      await vi.advanceTimersByTimeAsync(30_000);
    }
    http.expectOne('/api/runs/demo/run-1/template').flush({ title: 'Review', html: '<title>Review</title>', reads: ['a'] });
    await vi.advanceTimersByTimeAsync(10);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.views').textContent).toContain('Review');
    expect(text()).not.toContain('Trying again');
    fixture.destroy();
  });

  it('has its heading while the run is still loading', () => {
    const { fixture, page } = open({});
    page.detail.run.set(null);
    page.detail.error.set(null);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('swarm-skeleton')).not.toBeNull();
    expect([...fixture.nativeElement.querySelectorAll('h1')].map((h: Element) => h.textContent)).toEqual([page.runTitle('run-1')]);
    fixture.destroy();
  });

  it('shows the page in place of the agents, and opens an agent beside the tree or on its own page', async () => {
    stubBlobAddress();
    for (const desktop of [true, false]) {
      const { fixture, page, frame } = await withTemplate({ view: 'template' }, desktop);
      expect(frame()).not.toBeNull();
      expect(fixture.nativeElement.querySelector('swarm-run-tree, .side')).toBeNull();
      const go = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      page.openAgent('a');
      expect(go.mock.calls[0]).toEqual(desktop ? [['/run', 'demo', 'run-1'], { queryParams: { agent: 'a' } }] : [['/run', 'demo', 'run-1', 'leaf', 'a'], { queryParams: { view: 'template' } }]);
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });
});
