import { describe, expect, it } from 'vitest';
import { reduceEdges } from './graph-layout';

describe('graph-layout', () => {
  it('transitively reduces redundant upstream edges', () => {
    const map = new Map<string, string[]>([['a', []], ['b', ['a']], ['c', ['a', 'b']]]);
    expect(reduceEdges(map).get('c')).toEqual(['b']);
  });
});
