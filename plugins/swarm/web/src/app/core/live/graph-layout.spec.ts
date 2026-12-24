import { describe, expect, it } from 'vitest';
import { nodeSubgraph, reduceEdges } from './graph-layout';

describe('graph-layout', () => {
  it('transitively reduces redundant upstream edges', () => {
    const map = new Map<string, string[]>([['a', []], ['b', ['a']], ['c', ['a', 'b']]]);
    expect(reduceEdges(map).get('c')).toEqual(['b']);
  });

  it('finds the agents inside a step', () => {
    expect(nodeSubgraph([{ id: 'g', state: 'ok' }, { id: 'g/a', state: 'ok', parent: 'g' }, { id: 'h', state: 'ok' }], 'g')).toHaveLength(2);
  });
});
