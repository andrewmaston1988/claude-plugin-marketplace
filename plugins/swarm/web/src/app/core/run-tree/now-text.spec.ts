import { expect, it } from 'vitest';
import { TaskRow } from '../api/models';
import { nowText } from './run-tree';

it('names the answer tool in words, with or without an argument', () => {
  const doing = (activity: string) => nowText([{ id: 'a', state: 'running', activity } as TaskRow]);
  expect(['StructuredOutput', 'StructuredOutput src/x.rs', 'Read src/x.rs'].map(doing)).toEqual(['Writing its answer', 'Writing its answer', 'Read src/x.rs']);
});
