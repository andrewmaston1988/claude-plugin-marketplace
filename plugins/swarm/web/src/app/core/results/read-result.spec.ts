import { describe, expect, it } from 'vitest';
import { humanLabel } from '../names';
import { readResult, splitLead } from './read-result';

describe('readResult', () => {
  it('reads a finding: label, what is wrong, where, and the rest under plain names', () => {
    const { sections } = readResult({
      open_questions: ['Is it live?'],
      concerns: [{ label: 'BLOCKER', finding: 'Counts twice', file: 'a.rs', line: 3, quote: 'x + x', failure_scenario: 'A'.repeat(80), principle: '18', citation: 'verified' }],
    });
    expect(sections.map((s) => [s.label, s.count, s.tally])).toEqual([['Concerns', 1, '1 blocker'], ['Open questions', 1, '']]);
    expect(sections[0].entries[0]).toEqual({
      title: 'Counts twice', badges: [{ text: 'Blocker', tone: 'bad' }], where: 'a.rs:3', quote: 'x + x',
      facts: [{ label: 'Principle', value: '18' }], notes: [{ label: 'Failure scenario', value: 'A'.repeat(80) }], groups: [],
    });
    expect(sections[1].lines).toEqual(['Is it live?']);
  });

  it('reads a verdict whose finding is only a number', () => {
    const [verdicts] = readResult({ verdicts: [{ finding: 2, claim: 'It leaks', verdict: 'NOT-REAL', file: 'b.rs', line: 9 }] }).sections;
    expect(verdicts.entries[0]).toMatchObject({ title: 'It leaks', where: 'b.rs:9', facts: [{ label: 'Finding', value: '2' }] });
    expect(verdicts.tally).toBe('1 not real');
  });

  it('drops empty fields and says when a section is empty', () => {
    const { sections } = readResult({ pride: [], items: [{ item: 'Token', ends: '', readers: [], born: { file: null } }] });
    expect(sections.map((s) => [s.label, s.count])).toEqual([['Items', 1], ['Pride', 0]]);
    expect(sections[0].entries[0]).toMatchObject({ title: 'Token', facts: [], notes: [], groups: [] });
  });

  it('tells replies to another agent from findings', () => {
    const { sections } = readResult({ concerns: [{ finding: 'Leaks', label: 'BLOCKER' }], answers: [{ raised: 'Is it freed?', verdict: 'not mine' }], open_questions: [] });
    expect(sections.map((s) => [s.label, s.replies])).toEqual([['Concerns', false], ['Answers', true], ['Open questions', false]]);
  });

  it('nests what an entry holds', () => {
    const [items] = readResult([{ name: 'cache', writers: [{ file: 'w.rs', line: 1 }], kinds: ['a', 'b'] }]).sections;
    expect(items.entries[0].groups.map((g) => [g.label, g.entries.map((e) => e.title), g.lines])).toEqual([['Writers', ['w.rs:1'], []], ['Kinds', [], ['a', 'b']]]);
  });

  it('keeps the top-level values of a flat answer', () => {
    expect(readResult({ ok: true, path: 'x.png', note: 'Saved' })).toMatchObject({ where: 'x.png', facts: [{ label: 'Ok', value: 'Yes' }, { label: 'Note', value: 'Saved' }], sections: [] });
  });

  it('ends a headline on a whole thought and keeps the rest', () => {
    const text = 'forget_retry clears the copy but never retracts the queued bar, so after the player leaves the offer is still there and can be pressed';
    expect(splitLead(text)).toEqual({ lead: 'forget_retry clears the copy but never retracts the queued bar', rest: 'So after the player leaves the offer is still there and can be pressed' });
    const oneThought = 'word '.repeat(60).trim();
    expect(splitLead(oneThought)).toEqual({ lead: oneThought, rest: '' });
  });

  it('turns field names into words', () => {
    expect([humanLabel('need_vs_payload'), humanLabel('topPriorityFixes'), humanLabel('NOT-REAL')]).toEqual(['Need vs payload', 'Top priority fixes', 'Not real']);
  });
});
