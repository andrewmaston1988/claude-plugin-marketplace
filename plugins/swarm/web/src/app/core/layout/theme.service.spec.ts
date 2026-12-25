import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { THEME_KEY } from './theme.service';

it('reads the saved theme before the first paint under the name it is saved by', () => {
  expect(readFileSync('src/index.html', 'utf8')).toContain(`localStorage.getItem("${THEME_KEY}")`);
});
