import { describe, expect, it } from 'vitest';
import { humanLabel } from '../names';
import { readResult } from './read-result';

describe('readResult', () => {
  const long = 'word '.repeat(20).trim();

  it('keeps every field under its own name, short values apart from long ones', () => {
    const { groups } = readResult({ parts: [{ colour: 'Red', what_happened: long, size: 3, fits: true }] });
    expect(groups).toEqual([{
      label: 'Parts', count: 1, lines: [],
      entries: [{ facts: [{ label: 'Colour', value: 'Red' }, { label: 'Size', value: '3' }, { label: 'Fits', value: 'Yes' }], notes: [{ label: 'What happened', value: long }], groups: [] }],
    }]);
  });

  it('keeps the order it was written in and treats no field name as special', () => {
    const item = { zebra: 'a', verdict: 'b', finding: 'c', label: 'BLOCKER' };
    const { groups } = readResult({ zoo: [item], findings: [item], concerns: [] });
    expect(groups.map((g) => [g.label, g.count])).toEqual([['Zoo', 1], ['Findings', 1], ['Concerns', 0]]);
    expect(groups[1].entries).toEqual([{ facts: [{ label: 'Zebra', value: 'a' }, { label: 'Verdict', value: 'b' }, { label: 'Finding', value: 'c' }, { label: 'Label', value: 'BLOCKER' }], notes: [], groups: [] }]);
  });

  it('drops empty fields inside an entry', () => {
    const [items] = readResult({ items: [{ item: 'Token', ends: '', readers: [], born: { file: null } }] }).groups;
    expect(items.entries).toEqual([{ facts: [{ label: 'Item', value: 'Token' }], notes: [], groups: [] }]);
  });

  it('nests what an entry holds', () => {
    const [items] = readResult([{ name: 'cache', writers: [{ file: 'w.rs' }], kinds: ['a', 'b'] }]).groups;
    expect(items.entries[0].groups.map((g) => [g.label, g.entries.length, g.lines])).toEqual([['Writers', 1, []], ['Kinds', 0, ['a', 'b']]]);
  });

  it('reads a flat answer', () => {
    expect(readResult({ ok: true, path: 'x.png' })).toEqual({ facts: [{ label: 'Ok', value: 'Yes' }, { label: 'Path', value: 'x.png' }], notes: [], groups: [] });
  });

  it('turns field names into words', () => {
    expect([humanLabel('need_vs_payload'), humanLabel('topPriorityFixes'), humanLabel('NOT-REAL')]).toEqual(['Need vs payload', 'Top priority fixes', 'Not real']);
  });
});
