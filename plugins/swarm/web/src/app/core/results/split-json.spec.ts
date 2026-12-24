import { describe, expect, it } from 'vitest';
import { splitJson } from './split-json';

describe('splitJson', () => {
  it('splits fenced JSON blocks from prose', () => {
    expect(splitJson('Intro\n```json\n{"a":1}\n```\nOutro')).toEqual([
      { kind: 'text', text: 'Intro' },
      { kind: 'json', value: { a: 1 } },
      { kind: 'text', text: 'Outro' },
    ]);
  });
});
