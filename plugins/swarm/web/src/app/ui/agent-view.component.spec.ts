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

  const parts = (el: HTMLElement) => [...el.querySelectorAll<HTMLDetailsElement>('details.part')].map((d) => [d.querySelector('summary')?.textContent?.trim(), d.open]);

  it('lists the prompt and each part of the answer as closed headings, in words', async () => {
    const t = open('ok');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: 'Look for faults', outputJson: { open_questions: [], concerns: [{ finding: 'Leaks', failure_scenario: 'On exit' }], answers: [{ raised: 'Is it freed?', verdict: 'not mine' }] } });
    await t.settle();
    expect(t.el.querySelector('h1')?.textContent).toBe('Find');
    expect(t.el.querySelector('nav')).toBeNull();
    expect(parts(t.el)).toEqual([['Details', false], ['Prompt', false], ['Concerns 1', false], ['Answers 1', false]]);
    expect(t.text()).toContain('Failure scenario');
    expect(t.text()).not.toMatch(/failure_scenario|open_questions|[{}[\]]/);
    press(t.el, 'Show the raw answer');
    await t.settle();
    expect(t.text()).toContain('failure_scenario');
    t.fixture.destroy();
  });

  it('says what to do when an agent cannot be loaded, without the address', async () => {
    const t = open('ok');
    await t.ready;
    t.http.expectOne(URL).flush('no', { status: 401, statusText: 'No' });
    await t.settle();
    expect(t.text()).toContain('Open the dashboard from its full link.');
    expect(t.text()).not.toContain('/api/');
    t.fixture.destroy();
  });

  it("gives each agent of a shared row its own tab, holding that agent's prompt", async () => {
    const t = open('ok');
    await t.ready;
    const tasks = [
      { id: 'find-x', state: 'ok', provider: 'claude', model: 'one', depth: 0 },
      { id: 'verify-x', state: 'running', provider: 'ollama', model: 'two', depth: 1, after: ['find-x'], startedMs: 1000 },
    ] as TaskRow[];
    t.fixture.componentRef.setInput('run', { project: 'demo', name: 'run-1', startedMs: 1000, tasks } as RunDetail);
    for (const [id, model, prompt] of [['verify-x', 'two', 'Check it'], ['find-x', 'one', 'Look for it']]) {
      t.fixture.componentRef.setInput('agentId', id);
      await t.settle();
      t.http.expectOne((r) => r.url.endsWith(id)).flush({ prompt });
      await t.settle();
      expect([...t.el.querySelectorAll('nav a')].map((a) => a.textContent?.trim())).toEqual(['Find', 'Verify']);
      expect(t.el.querySelectorAll('nav a swarm-provider-logo')).toHaveLength(2);
      expect(!!t.el.querySelector('.facts a.pchip.pulse')).toBe(id === 'verify-x');
      expect(t.el.querySelector('nav .on')?.textContent?.trim()).toBe(id.startsWith('find') ? 'Find' : 'Verify');
      expect(t.el.querySelector('.facts')?.textContent).toContain(model);
      expect(t.el.querySelector('pre')?.textContent).toBe(prompt);
      expect(t.el.querySelector('.top .ring')).not.toBeNull();
    }
    t.fixture.destroy();
  });

  it('keeps a long list open when the answer is fetched again', async () => {
    const t = open('running');
    await t.ready;
    const outputJson = { sites: Array.from({ length: 20 }, (_, i) => `site ${i}`) };
    t.http.expectOne(URL).flush({ prompt: 'p', outputJson });
    await t.settle();
    press(t.el, 'Show all 20');
    await t.run('ok');
    t.http.expectOne(URL).flush({ prompt: 'p', outputJson });
    await t.settle();
    expect(t.el.querySelectorAll('swarm-result-section li')).toHaveLength(20);
    t.fixture.destroy();
  });

  it('gives a step without an agent no model pill', async () => {
    const t = open('ok');
    t.fixture.componentRef.setInput('run', { project: 'demo', name: 'run-1', startedMs: 1000, tasks: [{ id: 'find', state: 'ok', kind: 'agentless', model: 'integrate' }] } as RunDetail);
    await t.settle();
    expect(t.el.querySelector('.pchip')).toBeNull();
    expect(t.text()).not.toContain('integrate');
    t.fixture.destroy();
  });

  it('holds the place of the prompt and answer while they load', async () => {
    const t = open('ok');
    await t.ready;
    expect(t.el.querySelector('swarm-skeleton[role=status]')?.textContent).toContain('Loading the prompt and answer');
    expect(t.text()).not.toContain('Nothing came back');
    t.http.expectOne(URL).flush({ prompt: 'Look', output: 'All good' });
    await t.settle();
    expect(t.el.querySelector('swarm-skeleton')).toBeNull();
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
    expect(t.text()).toContain('Read the findings');
    expect(t.el.querySelector('.top .ring')).toBeNull();
    expect(t.text()).not.toContain('As written');
    t.fixture.destroy();
  });

  it('shows a reused agent as Done, and Not needed when condition was false', async () => {
    const t = open('ok');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: 'p', output: 'ok' });
    t.fixture.componentRef.setInput('run', {
      project: 'demo',
      name: 'run-1',
      startedMs: 1000,
      tasks: [{ id: 'find', state: 'skipped', durationMs: 60_000, depth: 0 }],
    } as RunDetail);
    await t.settle();
    expect(t.el.querySelector('swarm-state-icon')?.className).toBe('tone-done');
    expect(t.text()).toContain('Done in 1m');
    expect(t.text()).not.toContain('Kept');

    t.fixture.componentRef.setInput('run', {
      project: 'demo',
      name: 'run-1',
      startedMs: 1000,
      tasks: [{ id: 'find', state: 'skipped', depth: 0 }],
    } as RunDetail);
    await t.settle();
    expect(t.el.querySelector('swarm-state-icon')?.className).toBe('tone-skip');
    expect(t.text()).toContain('Not needed: its condition was false');
    t.fixture.destroy();
  });
});
