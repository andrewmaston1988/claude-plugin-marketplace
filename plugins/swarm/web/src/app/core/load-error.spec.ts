import { HttpErrorResponse } from '@angular/common/http';
import { expect, it } from 'vitest';
import { loadError } from './load-error';

it('never shows the address in an error, and says what to do', () => {
  const said = (status: number) => loadError(new HttpErrorResponse({ status, statusText: 'x', url: 'http://pc:7331/api/runs?t=secret' }));
  expect([0, 401, 403, 404, 500].map(said)).toEqual([
    'The dashboard is not answering. Run `swarm serve status` on the PC.',
    'This link is missing its access code. Open the dashboard from its full link.',
    'This link is missing its access code. Open the dashboard from its full link.',
    'Not found. It may have been removed.',
    'The dashboard had a problem (500).',
  ]);
  expect(loadError(new Error('Http failure response for http://pc:7331/?t=secret'))).toBe('The dashboard had a problem.');
});
