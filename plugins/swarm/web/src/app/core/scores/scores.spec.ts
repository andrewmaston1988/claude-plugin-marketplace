import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import saved from '../../testing/saved-scores.json';
import { PerfResponse } from '../api/models';
import { FEW_COST_GRADES, FEW_GRADES, WENT_WRONG, aspectName, groupModels, scoreScale, skillRows, trustOf } from './scores';

const perf = saved.perf as unknown as PerfResponse;
const ranks = saved.ranks as Record<string, number | null>;

const engine = (file: string) => readFileSync(`../rust/src/${file}.rs`, 'utf8');

describe('scores', () => {
  it("uses the engine's own limits and has a word for every way work goes wrong", () => {
    expect(engine('scores/aggregate')).toContain(`const PROVISIONAL_N: u64 = ${FEW_GRADES};`);
    expect(engine('cost_view')).toContain(`const FEW_COST_GRADES: u64 = ${FEW_COST_GRADES};`);
    const list = (name: string) => [...new RegExp(`pub const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`).exec(engine('aspects'))![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const fault = list('OUTCOMES').filter((o) => o !== 'completed' && !list('INFRA_OUTCOMES').includes(o));
    expect(WENT_WRONG.map(([key]) => key)).toEqual(fault);
  });

  it('numbers models as the server does, leaving out replaced and ungraded ones', () => {
    const groups = groupModels([...perf.overall!, { model: 'new', n: 0, combined: null as never }]);
    const placed = Object.values(groups).flat();
    expect(placed).toHaveLength(perf.overall!.length + 1);
    expect(Object.fromEntries(placed.map((row) => [row.model, row.place]))).toEqual({ ...ranks, new: null });
    expect(groups.ungraded.map((row) => row.model)).toContain('new');
    expect(groups.replaced.length).toBeGreaterThan(10);
  });

  it('keeps the place of a model with few grades', () => {
    const { ranked, few } = groupModels([{ model: 'a', combined: 9 }, { model: 'b', combined: 8, provisional: true }, { model: 'c', combined: 7 }]);
    expect(ranked.map((row) => row.place)).toEqual([1, 3]);
    expect(few).toEqual([{ model: 'b', combined: 8, provisional: true, place: 2 }]);
  });

  it('marks the best model of each skill, never one that is replaced or has few grades', () => {
    const cells = [{ model: 'old', n: 90, weighted: 9.9 }, { model: 'thin', n: 2, weighted: 9.5, provisional: true }, { model: 'good', n: 50, weighted: 8 }, { model: 'better', n: 50, weighted: 8.5 }, { model: 'none', n: 0 }];
    const [depth] = skillRows([{ aspect: 'depth', cells }], [{ model: 'good' }, { model: 'thin' }, { model: 'better' }, { model: 'none' }]);
    expect(depth.best).toBe('better');
    expect(depth.top.map((cell) => cell.model)).toEqual(['better', 'good']);
    expect([...depth.cells.keys()].sort()).toEqual(['better', 'good', 'thin']);
  });

  it('names all the skills, and one it does not know in words', () => {
    expect(perf.aspects.map(aspectName)).toEqual(['Followed the task', 'Handover', 'Accuracy', 'Depth', 'Judgement', 'Reading code', 'Writing code', 'Search', 'Web', 'Images', 'Geometry']);
    expect(aspectName('tool_use')).toBe('Tool use');
  });

  it('puts whole numbers around the scores, at least two apart', () => {
    expect(scoreScale([6.8, 8.96, null])).toEqual([6, 9]);
    expect(scoreScale([8.2, 8.4])).toEqual([8, 10]);
    expect(scoreScale([10])).toEqual([8, 10]);
    expect(scoreScale([0.5])).toEqual([0, 2]);
    expect(scoreScale([])).toEqual([0, 10]);
  });

  it('adds up what went wrong without counting limits and faults', () => {
    const byOutcome = { completed: 15, wrong: 2, timeout: 3, quota: 7, harness: 1 };
    expect(trustOf({ model: 'm', providers: [], total: 20, infra: 8, byOutcome })).toEqual({ share: 0.25, said: '2 wrong, 3 timed out, of 20', infra: 8 });
  });

  it('has no share for a model that only met limits', () => {
    expect(trustOf({ model: 'm', providers: [], total: 0, infra: 4, byOutcome: { quota: 4 } })).toEqual({ share: null, said: '', infra: 4 });
  });
});
