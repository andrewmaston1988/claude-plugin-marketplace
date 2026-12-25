import { describe, expect, it } from 'vitest';
import { answerOf, resultParts } from './answer-parts';

const fence = (json: string) => `Checked them all.\n\`\`\`json\n${json}\n\`\`\`\nDone.`;

describe('answerOf', () => {
  it('gives the object when the whole answer is JSON, or text around one block of it', () => {
    expect(answerOf({ output: '{"a":1}' })).toEqual({ a: 1 });
    expect(answerOf({ output: { a: 1 } })).toEqual({ a: 1 });
    expect(answerOf({ output: fence('["x"]') })).toEqual(['x']);
    expect(answerOf({ output: 'Here it is: {"a":1} as asked' })).toEqual({ a: 1 });
  });

  it('gives the text when there is no block or more than one, so nothing is dropped', () => {
    for (const output of ['All good.', '{"a":1} {"b":2}', `${fence('{"a":1}')}\n${fence('{"b":2}')}`, 'First {"a":1}\nthen {"b":2}']) {
      expect(answerOf({ output })).toBe(output);
    }
    expect(answerOf({ output: null })).toBeNull();
  });

  it('does not take a reference such as [1] for an answer', () => {
    expect(answerOf({ output: 'See [1] and [2, 3].' })).toBe('See [1] and [2, 3].');
    expect(answerOf({ output: 'As in [1]: {"a":1}' })).toEqual({ a: 1 });
  });

  it('leaves the words around a block to the agent screen', () => {
    expect(resultParts({ output: fence('{"a":1}') }).map((p) => p.kind)).toEqual(['text', 'json', 'text']);
  });
});
