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

  it('puts every dot on its own row', () => {
    const { fixture, el } = draw([
      { id: 'walk', state: 'ok' },
      { id: 'a', state: 'failed', after: ['walk'] },
      { id: 'b', state: 'ok', after: ['walk'] },
      { id: 'gate', state: 'ok', after: ['a', 'b'] },
    ]);
    const heights = [...el.querySelectorAll('li')].map((li) => parseFloat(li.style.height));
    const middles = heights.map((h, i) => heights.slice(0, i).reduce((x, y) => x + y, 0) + h / 2);
    expect([...el.querySelectorAll('circle')].map((c) => Number(c.getAttribute('cy')))).toEqual(middles);
    fixture.destroy();
  });

  it('draws no bar for an agent kept from an earlier attempt', () => {
    const { fixture, el } = draw([
      { id: 'none', state: 'ok', durationMs: 5000 },
      { id: 'before', state: 'ok', startedMs: 2000, durationMs: 5000 },
      { id: 'now', state: 'ok', startedMs: 15_000, durationMs: 5000 },
    ]);
    const bars = [...el.querySelectorAll<HTMLElement>('.tree .clock i')];
    expect(bars.map((b) => [b.style.left, b.style.width])).toEqual([['50%', '50%']]);
    fixture.destroy();
  });

  it('folds with a button and opens an agent with a link', () => {
    const { fixture, el } = draw([
      { id: 'walk', state: 'ok' },
      { id: 'a', state: 'ok', after: ['walk'] },
      { id: 'b', state: 'ok', after: ['walk'] },
      { id: 'solo', state: 'ok' },
    ], { compact: true });
    const folds: unknown[] = [];
    fixture.componentInstance.foldChange.subscribe((f) => folds.push(f));
    const button = el.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    button?.click();
    expect(folds).toEqual([{ id: 'walk', open: true }]);
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/run/demo/one/leaf/solo');
    fixture.destroy();
  });
});
