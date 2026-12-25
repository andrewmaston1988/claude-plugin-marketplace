import { describe, expect, it } from 'vitest';
import saved from '../../testing/saved-scores.json';
import { CostBest, CostSection, CostSectionRow } from '../api/models';
import { placePoints } from './value-chart';

const row = (model: string, multiplier: number | null, weighted: number | null, over: Partial<CostSectionRow> = {}): CostSectionRow =>
  ({ provider: 'p', model, value: null, multiplier, coins: 1, weighted, n: 50, provisional: false, unmeasured: multiplier == null, onFrontier: false, measuredRequests: null, evidence: null, ...over });
const best = (model: string) => ({ model }) as CostBest;
const at = { width: 340, height: 240, picked: null, best: null };

describe('placePoints', () => {
  it('places a dearer model further right and a better one higher', () => {
    const { points, xEnds, yEnds } = placePoints([row('dear', 100, 8.9), row('cheap', 1, 7.1), row('middle', 10, 8)], at);
    const [dear, cheap, middle] = points;
    expect([cheap.left, middle.left, dear.left]).toEqual([5, 50, 95]);
    expect(dear.top).toBeLessThan(middle.top);
    expect(middle.top).toBeLessThan(cheap.top);
    expect([xEnds, yEnds]).toEqual([['1×', '100×'], [7, 9]]);
  });

  it('counts the models it cannot place', () => {
    const chart = placePoints([row('a', 1, 8), row('no score', 2, null), row('no cost', null, 8), row('neither', null, null)], at);
    expect(chart.points.map((p) => p.model)).toEqual(['a']);
    expect(chart.left).toBe(3);
    expect(placePoints([], at)).toMatchObject({ points: [], left: 0 });
  });

  it('joins only the models nothing cheaper beats, cheapest first', () => {
    const { line, points } = placePoints([row('c', 100, 9, { onFrontier: true }), row('b', 10, 7.5), row('a', 1, 7, { onFrontier: true })], at);
    expect(line).toBe(`${points[2].left},${points[2].top} ${points[0].left},${points[0].top}`);
  });

  it("marks the server's best value, also when it is not on the line", () => {
    const { points } = placePoints([row('line', 1, 9, { onFrontier: true }), row('best', 2, 8)], { ...at, best: best('best') });
    expect(points.filter((p) => p.best).map((p) => p.model)).toEqual(['best']);
  });

  it.each([[295, 240], [340, 240], [640, 340]])('never overlaps two labels, nor a point, at %i wide', (width, height) => {
    const sections = saved.perf.views.cost.sections as unknown as CostSection[];
    expect(sections).toHaveLength(5);
    for (const { provider, rows, best } of sections) {
      const { labels, points } = placePoints(rows, { width, height, picked: rows[0].model, best });
      expect(labels.length, provider).toBeGreaterThan(1);
      const boxes = [...labels.map((l) => l.box), ...points.map((p) => [(p.left / 100) * width - 5, (p.top / 100) * height - 5, (p.left / 100) * width + 5, (p.top / 100) * height + 5])];
      labels.forEach((label, i) => {
        const [l, t, r, b] = label.box;
        expect(l >= 0 && t >= 0 && r <= width && b <= height, `${provider} ${label.name} inside`).toBe(true);
        boxes.forEach((o, j) => {
          if (i !== j) expect(l < o[2] && o[0] < r && t < o[3] && o[1] < b, `${provider} ${label.name}`).toBe(false);
        });
      });
    }
  });
});
