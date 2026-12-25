import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { signal } from '@angular/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LayoutService } from '../../core/layout/layout.service';
import { RunDetailPage } from './run-detail.page';

const task = (id: string, state: string, after: string[] = []) => ({ id, state, after, depth: 0 });

describe('RunDetailPage', () => {
  afterEach(() => TestBed.resetTestingModule());

  const open = (run: object, { desktop = false, query = {} } = {}) => {
    TestBed.configureTestingModule({
      imports: [RunDetailPage],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: LayoutService, useValue: { isDesktop: signal(desktop) } },
        {
          provide: ActivatedRoute,
          useValue: { paramMap: of(convertToParamMap({ project: 'demo', name: 'run-1' })), queryParamMap: of(convertToParamMap(query)) },
        },
      ],
    });
    const fixture = TestBed.createComponent(RunDetailPage);
    fixture.detectChanges();
    const load = (more: object = {}) => {
      fixture.componentInstance.detail.run.set({ project: 'demo', name: 'run-1', startedMs: 1000, tasks: [], ...run, ...more } as never);
      fixture.detectChanges();
    };
    load();
    return { fixture, page: fixture.componentInstance, load, text: () => fixture.nativeElement.textContent as string };
  };

  it('shows the counts, the time taken and the agents', () => {
    const { fixture, text } = open({ finishedMs: 5000, tasks: [task('walk-0', 'ok')] });
    expect(text()).toContain('Finished, 1 agent');
    expect(text()).not.toContain('done');
    expect(text()).toContain('Took 4s');
    expect(text()).toContain('Walk 0');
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
});
