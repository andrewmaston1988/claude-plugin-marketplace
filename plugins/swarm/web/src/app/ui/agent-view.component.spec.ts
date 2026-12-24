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

  it('puts the prompt before the result and counts a single list', async () => {
    const t = open('ok');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: 'Look for faults', outputJson: { findings: [{ a: 1 }, { a: 2 }] } });
    await t.settle();
    expect(t.text().indexOf('Look for faults')).toBeGreaterThan(-1);
    expect(t.text().indexOf('Look for faults')).toBeLessThan(t.text().indexOf('Result, 2 findings'));
    expect(t.text()).toContain('Prompt sent');
    t.fixture.destroy();
  });

  it('says when the prompt is only the written one, and fetches the sent one when the agent finishes', async () => {
    const t = open('running');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: 'Read {{result}}', authored: true });
    await t.settle();
    expect(t.text()).toContain('As written. The sent version appears when it finishes.');

    await t.run('running');
    t.http.expectNone(URL);

    await t.run('ok');
    expect(t.text()).toContain('Read {{result}}');
    t.http.expectOne(URL).flush({ prompt: 'Read the findings', output: 'All good' });
    await t.settle();
    expect(t.text()).toContain('Read the findings');
    expect(t.text()).toContain('All good');
    expect(t.text()).not.toContain('As written');
    t.fixture.destroy();
  });

  it('shortens a long prompt until asked', async () => {
    const t = open('ok');
    await t.ready;
    t.http.expectOne(URL).flush({ prompt: 'x'.repeat(10_000) });
    await t.settle();
    const button = [...t.el.querySelectorAll('button')].find((b) => b.textContent?.includes('10,000 characters'));
    expect(t.el.querySelector('pre')?.textContent?.length).toBeLessThan(1000);
    button?.click();
    await t.settle();
    expect(t.el.querySelector('pre')?.textContent?.length).toBe(10_000);
    t.fixture.destroy();
  });
});
