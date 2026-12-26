import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskRow } from '../core/api/models';
import { RunTreeComponent } from './run-tree.component';

describe('RunTreeComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  const draw = (tasks: Partial<TaskRow>[], inputs: Record<string, unknown> = {}) => {
    TestBed.configureTestingModule({ imports: [RunTreeComponent], providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(RunTreeComponent);
    const all = { tasks, runLink: ['/run', 'demo', 'one'], startMs: 10_000, endMs: 20_000, nowMs: 90_000, ...inputs };
    for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  };

  it('puts every dot level with the name on its own row', () => {
    const { fixture, el } = draw([
      { id: 'walk', state: 'ok' },
      { id: 'a', state: 'failed', error: 'No commit', after: ['walk'] },
      { id: 'b', state: 'ok', after: ['walk'] },
      { id: 'gate', state: 'ok', after: ['a', 'b'] },
    ], { folds: new Map([['track:walk', true]]), compact: true });
    const heights = [...el.querySelectorAll('li')].map((li) => parseFloat(li.style.height));
    expect(heights).toEqual([40, 42, 62, 42, 42]);
    const middles = heights.map((_, i) => heights.slice(0, i).reduce((x, y) => x + y, 0) + (i ? 16 : 20));
    expect([...el.querySelectorAll('circle')].map((c) => Number(c.getAttribute('cy')))).toEqual(middles);
    fixture.destroy();
  });

  it('puts a moving ring on a working agent only', () => {
    const { fixture, el } = draw([
      { id: 'a', state: 'running' },
      { id: 'b', state: 'ok' },
      { id: 'c', state: 'retrying' },
      { id: 'd', state: 'pending' },
    ]);
    const working = el.querySelector('circle.tone-run');
    expect([...el.querySelectorAll('circle.ring')].map((c) => c.getAttribute('cy'))).toEqual([working?.getAttribute('cy')]);
    fixture.destroy();
  });

  it('draws no bar for an agent reused from an earlier attempt, and gives it the done tone', () => {
    const { fixture, el } = draw([
      { id: 'reused', state: 'skipped', durationMs: 5000 },
      { id: 'unneeded', state: 'skipped' },
      { id: 'before', state: 'ok', startedMs: 2000, durationMs: 5000 },
      { id: 'now', state: 'ok', startedMs: 15_000, durationMs: 5000 },
    ]);
    const bars = [...el.querySelectorAll<HTMLElement>('.tree .clock i')];
    expect(bars.map((b) => [b.style.left, b.style.width])).toEqual([['50%', '50%']]);
    const dots = [...el.querySelectorAll('circle')].map((c) => c.getAttribute('class'));
    expect(dots).toEqual(['tone-done', 'tone-skip', 'tone-done', 'tone-done']);
    expect(el.querySelector('.line .state')?.textContent?.trim()).toBe('Done 5s');
    fixture.destroy();
  });

  it('places waiting lines in a folded track as a short grey sliver at the right edge until they start or the run ends', () => {
    const tasks: Partial<TaskRow>[] = [
      { id: 'walk', state: 'ok', startedMs: 10_000, durationMs: 2000 },
      { id: 'find-a', state: 'running', startedMs: 12_000, after: ['walk'] },
      { id: 'verify-a', state: 'pending', after: ['find-a'] },
      { id: 'find-b', state: 'pending', after: ['walk'] },
      { id: 'verify-b', state: 'pending', after: ['find-b'] },
      { id: 'find-c', state: 'pending', after: ['walk'] },
    ];
    const { fixture, el } = draw(tasks, { endMs: null });
    const grey = () => [...el.querySelectorAll<HTMLElement>('.folded .clock .tone-wait')].map((b) => [b.style.left, b.style.width]);
    expect(grey()).toEqual([['95%', '5%'], ['95%', '5%']]);
    expect(el.querySelector<HTMLElement>('.scale span.last')?.style.left).toBe('95%');
    const tops = [...el.querySelectorAll<HTMLElement>('.folded .clock i')].map((b) => b.style.top);
    expect(new Set(tops).size).toBe(4);
    fixture.componentRef.setInput('tasks', tasks.map((t) => (t.id === 'find-b' ? { ...t, state: 'running', startedMs: 13_000 } : t)));
    fixture.detectChanges();
    expect(grey().length).toBe(1);
    fixture.componentRef.setInput('endMs', 20_000);
    fixture.detectChanges();
    expect(grey()).toEqual([]);
    expect(el.querySelector<HTMLElement>('.scale span.last')?.style.left).toBe('100%');
    fixture.destroy();
  });

  it('leaves room before the last time on the scale, on a wide screen too', () => {
    const { fixture, el } = draw([{ id: 'a', state: 'ok', startedMs: 1000, durationMs: 2_640_000 }], { startMs: 1000, endMs: 2_641_000 });
    expect([...el.querySelectorAll('.scale span')].map((e) => e.textContent?.trim())).toEqual(['Start', '10m', '20m', '30m', '44m']);
    fixture.destroy();
  });

  it('marks the time since the run started, ending on the length of the run', () => {
    const { fixture, el } = draw([{ id: 'a', state: 'ok', startedMs: 1000, durationMs: 895_000 }]);
    fixture.componentRef.setInput('compact', true);
    fixture.componentRef.setInput('startMs', 1000);
    fixture.componentRef.setInput('endMs', 896_000);
    fixture.detectChanges();
    expect([...el.querySelectorAll('.scale span')].map((e) => e.textContent?.trim())).toEqual(['Start', '5m', '10m', '14m']);
    fixture.destroy();
  });

  it('says which model ran, what a working agent is doing, and why one failed', () => {
    const { fixture, el } = draw([
      { id: 'a', state: 'running', provider: 'ollama', model: 'flash:cloud', activity: 'Grep("handler")' },
      { id: 'b', state: 'failed', error: 'No commit' },
      { id: 'c', state: 'ok', provider: 'ollama', model: 'flash:cloud', activity: 'Read(x)' },
    ] as Partial<TaskRow>[]);
    expect([...el.querySelectorAll('.line')].map((e) => [e.querySelector('.pchip')?.textContent?.trim(), e.querySelector('.now')?.textContent])).toEqual([['flash', 'Grep("handler")'], [undefined, 'No commit'], ['flash', undefined]]);
    fixture.destroy();
  });

  it('shows a logo for each provider on a row, beating while its agent works', () => {
    const { fixture, el } = draw([
      { id: 'solo', state: 'ok', provider: 'ollama', model: 'one' },
      { id: 'find-x', state: 'ok', provider: 'ollama', model: 'one' },
      { id: 'verify-x', state: 'running', provider: 'claude', model: 'two', after: ['find-x'] },
      { id: 'find-y', state: 'ok', provider: 'ollama', model: 'one' },
      { id: 'verify-y', state: 'ok', provider: 'ollama', model: 'one', after: ['find-y'] },
    ]);
    const chips = (row: Element) => [...row.querySelectorAll('.pchip')].map((c) => [c.textContent?.trim(), c.classList.contains('pulse')]);
    expect([...el.querySelectorAll('.line')].map(chips)).toEqual([[['one', false]], [['one', false], ['two', true]], [['one', false]]]);
    fixture.destroy();
  });

  it('names a provider only for the models it ran', () => {
    const { fixture, el } = draw([
      { id: 'a', state: 'ok', provider: 'ollama' },
      { id: 'b', state: 'ok', provider: 'ollama', model: 'one', after: ['a'] },
    ]);
    expect([...el.querySelectorAll('.pchip')].map((c) => c.textContent?.trim())).toEqual(['one']);
    fixture.destroy();
  });

  it('shows the provider of an agent whose model is not known', () => {
    const { fixture, el } = draw([{ id: 'a', state: 'ok', provider: 'ollama' }]);
    expect(el.querySelectorAll('.pchip').length).toBe(1);
    fixture.destroy();
  });

  it('brings the picked agent into view once, not on every update', () => {
    const seen: (string | null | undefined)[] = [];
    const proto = Element.prototype as { scrollIntoView?: unknown };
    proto.scrollIntoView = function (this: Element) { seen.push(this.querySelector('.name')?.textContent); };
    const tasks = [{ id: 'one', state: 'ok' }, { id: 'two', state: 'ok' }];
    const { fixture } = draw(tasks, { picked: 'two' });
    fixture.componentRef.setInput('tasks', [...tasks]);
    fixture.detectChanges();
    expect(seen).toEqual(['Two']);
    delete proto.scrollIntoView;
    fixture.destroy();
  });

  it('says what is happening in a folded track without quoting one of its agents', () => {
    const { fixture, el } = draw([
      { id: 'walk', state: 'ok' },
      { id: 'a', state: 'running', after: ['walk'], activity: 'Read(x)' },
      { id: 'b', state: 'pending', after: ['walk'] },
      { id: 'solo', state: 'ok' },
    ]);
    expect(el.querySelector('.folded .about')?.textContent?.trim()).toBe('1 working, 1 waiting');
    fixture.destroy();
  });

  it('folds with a button and opens an agent with a link', () => {
    const { fixture, el } = draw([
      { id: 'walk', state: 'ok' },
      { id: 'a', state: 'ok', after: ['walk'] },
      { id: 'b', state: 'ok', after: ['walk'] },
      { id: 'solo', state: 'ok' },
    ], { compact: true, folds: new Map([['track:walk', true]]) });
    const folds: unknown[] = [];
    fixture.componentInstance.foldChange.subscribe((f) => folds.push(f));
    const button = el.querySelector<HTMLButtonElement>('button.track');
    button?.click();
    expect(folds).toEqual([{ id: 'track:walk', open: false }]);
    expect([...el.querySelectorAll('a')].map((a) => a.getAttribute('href')?.split('/').pop())).toEqual(['walk', 'a', 'b', 'solo']);
    fixture.destroy();
  });

  it('picks an agent beside the tree where there is room for it', () => {
    const { fixture, el } = draw([{ id: 'a', state: 'ok' }, { id: 'b', state: 'ok' }]);
    expect([...el.querySelectorAll('a.line')].map((a) => a.getAttribute('href'))).toEqual(['/?agent=a', '/?agent=b']);
    fixture.destroy();
  });
});
