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

  it('leaves the words around a block to the agent screen, also when the block is stored apart', () => {
    for (const leaf of [{ output: fence('{"a":1}') }, { output: fence('{"a":1}'), outputJson: { a: 1 } }]) {
      expect(resultParts(leaf).map((p) => p.kind)).toEqual(['text', 'json', 'text']);
    }
  });

  it('keeps the words when the server left out empty fields or marked a citation, and shows what it stored', () => {
    const written = '{"note":null,"found":[{"line":3,"file":"a.ts","why":null}]}';
    const outputJson = { found: [{ file: 'a.ts', line: 3, citation: 'verified' }] };
    expect(resultParts({ output: fence(written), outputJson }).map((p) => p.value ?? p.text)).toEqual(['Checked them all.', outputJson, 'Done.']);
    for (const other of [{ found: [] }, { found: [{ file: 'a.ts', line: 4 }] }, { found: [{ file: 'a.ts', line: 3, extra: 1 }] }, { found: [{ file: 'a.ts' }] }]) {
      expect(resultParts({ output: fence(written), outputJson: other })).toHaveLength(1);
    }
  });

  it('trusts the block stored apart when the text does not hold it', () => {
    for (const output of [undefined, 'Merged two branches.', fence('{"b":2}')]) {
      expect(resultParts({ output, outputJson: { a: 1 } })).toEqual([{ kind: 'json', value: { a: 1 } }]);
    }
  });
});
