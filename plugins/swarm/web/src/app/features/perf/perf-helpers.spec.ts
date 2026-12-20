import { describe, expect, it } from 'vitest';
import { formatCellSub, ragColorForRank, rankWithSuperseded } from './perf-helpers';

describe('perf-helpers', () => {
  it('keeps active ranks sequential and assigns dot to superseded rows', () => {
    const rows = [
      { model: 'm1' },
      { model: 'm-old', supersededBy: 'm1' },
      { model: 'm2' },
    ];
    const hidden = rankWithSuperseded(rows, false);
    expect(hidden.map((r) => [r.row.model, r.pos, r.place])).toEqual([
      ['m1', 1, 1],
      ['m2', 2, 2],
    ]);

    const shown = rankWithSuperseded(rows, true);
    expect(shown.map((r) => [r.row.model, r.pos, r.place])).toEqual([
      ['m1', 1, 1],
      ['m-old', '·', 0],
      ['m2', 2, 2],
    ]);
  });

  it('computes RAG gradient for rank >= 4 and formats cell sub tags', () => {
    expect(ragColorForRank(3, 10)).toBeNull();
    expect(ragColorForRank(4, 10)).toMatch(/^rgb\(/);
    const sub = formatCellSub({ n: 3, mean: 7.5, wrong: 0.2, provisional: true, supersededBy: 'm2' });
    expect(sub.lead).toContain('n=3');
    expect(sub.lead).toContain('20% wrong');
    expect(sub.tags).toEqual(['provisional n<5', 'superseded by m2']);
  });
});
