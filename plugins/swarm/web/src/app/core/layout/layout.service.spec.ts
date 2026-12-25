import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DESKTOP_QUERY } from './layout.service';

it('changes at the width the styles change at', () => {
  const width = /\$desktop: ([^;]+);/.exec(readFileSync('src/styles/_mixins.scss', 'utf8'))?.[1];
  expect(DESKTOP_QUERY).toBe(`(min-width: ${width})`);
});
