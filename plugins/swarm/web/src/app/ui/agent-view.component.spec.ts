import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it } from 'vitest';
import { RunDetail, TaskRow } from '../core/api/models';
import { AgentViewComponent } from './agent-view.component';

const URL = '/api/runs/demo/run-1/leaves/find';

describe('AgentViewComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  const open = (state: string) => {
    TestBed.configureTestingModule({
      imports: [AgentViewComponent],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(AgentViewComponent);
    const http = TestBed.inject(HttpTestingController);
    const settle = async () => {
      fixture.detectChanges();
      await Promise.resolve();
      fixture.detectChanges();
    };
    const run = async (next: string) => {
      const tasks = [{ id: 'find', state: next, depth: 0, model: 'm', startedMs: 1000 }] as TaskRow[];
      fixture.componentRef.setInput('run', { project: 'demo', name: 'run-1', startedMs: 1000, tasks } as RunDetail);
      await settle();
    };
    fixture.componentRef.setInput('agentId', 'find');
    fixture.componentRef.setInput('nowMs', 5000);
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, http, run, settle, text: () => el.textContent ?? '', el, ready: run(state) };
  };

  const press = (el: HTMLElement, label: string) => [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(label))?.click();

  it('opens a finished agent on its answer in words, with the prompt one press away', async () => {
    const t = open('ok');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: 'Look for faults', outputJson: { open_questions: [], concerns: [{ finding: 'Leaks', failure_scenario: 'On exit' }], answers: [{ raised: 'Is it freed?', verdict: 'not mine' }] } });
    await t.settle();
    expect(t.el.querySelector('h1')?.textContent).toBe('Find');
    expect(t.el.querySelector('.lines')?.textContent).toBe('Open questions none, Concerns 1, Answers 1');
    expect(t.text()).not.toContain('Leaks');
    press(t.el, 'Show the whole answer');
    await t.settle();
    expect(t.text()).toContain('Leaks');
    expect(t.text()).toContain('Failure scenario');
    expect([...t.el.querySelectorAll('details.part')].map((d) => [d.querySelector('summary')?.textContent?.trim(), (d as HTMLDetailsElement).open])).toEqual([['Details', false], ['Concerns 1', false], ['Answers 1', false]]);
    expect(t.text()).not.toMatch(/failure_scenario|open_questions|[{}[\]]/);
    expect(t.text()).not.toContain('Look for faults');
    press(t.el, 'Prompt');
    await t.settle();
    expect(t.text()).toContain('Look for faults');
    t.fixture.destroy();
  });

  it('shows only the start of a long prompt until it is opened', async () => {
    const t = open('ok');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: `# Your job\n\n${'Read every file. '.repeat(60)}THE END`, output: 'All good' });
    await t.settle();
    expect(t.text()).toContain('All good');
    press(t.el, 'Prompt');
    await t.settle();
    expect(t.el.querySelector('.lines')?.textContent).toMatch(/^Your job Read every file/);
    expect(t.text()).not.toContain('THE END');
    press(t.el, 'Show the whole prompt');
    await t.settle();
    expect(t.text()).toContain('THE END');
    t.fixture.destroy();
  });

  it('says when the prompt is only the written one, and fetches the sent one when the agent finishes', async () => {
    const t = open('running');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: 'Read {{result}}', authored: true });
    await t.settle();
    expect(t.text()).toContain('As written. The sent version appears when it finishes.');
    expect(t.el.querySelector('.top .ring')).not.toBeNull();

    await t.run('running');
    t.http.expectNone(URL);

    await t.run('ok');
    t.http.expectOne(URL).flush({ prompt: 'Read the findings', output: 'All good' });
    await t.settle();
    expect(t.text()).toContain('All good');
    press(t.el, 'Prompt');
    await t.settle();
    expect(t.text()).toContain('Read the findings');
    expect(t.el.querySelector('.top .ring')).toBeNull();
    expect(t.text()).not.toContain('As written');
    t.fixture.destroy();
  });
});
