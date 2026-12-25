import { describe, expect, it } from 'vitest';
import { ProseList, readProse, readSpans } from './read-prose';

describe('readProse', () => {
  it('reads headings, lists with wrapped lines, code and tables', () => {
    const blocks = readProse('### Concerns\n- **[BLOCKER]** `a()` leaks\n  badly\n  - nested\n\nDone\n```js\n- not a list\n```\n| a | b |\n|---|---|\n| 1 | 2 |');
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'list', 'para', 'code', 'table']);
    const list = blocks[1];
    const said = (l: ProseList): unknown[] => l.items.map((i) => [i.spans.map((s) => s.text).join(''), ...i.lists.map(said)]);
    expect(said(list as ProseList)).toEqual([['[BLOCKER] a() leaks badly', [['nested']]]]);
    expect(blocks[3]).toEqual({ kind: 'code', text: '- not a list' });
  });

  it('sets code names apart even without backticks', () => {
    expect(readSpans('clears retry_offered and LineKey::RetryOffer, e.g. now').filter((s) => s.kind === 'code').map((s) => s.text)).toEqual(['retry_offered', 'LineKey::RetryOffer']);
  });

  it('leaves stray marks alone', () => {
    expect(readSpans('2 ** 3 and `open').map((s) => s.kind)).toEqual(['text']);
  });
});
