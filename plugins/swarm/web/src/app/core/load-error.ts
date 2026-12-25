import { HttpErrorResponse } from '@angular/common/http';

/** What went wrong and what to do. Never the error's own text, which holds the address and its access code. */
export function loadError(err: unknown): string {
  if (!(err instanceof HttpErrorResponse)) return 'The dashboard had a problem.';
  switch (err.status) {
    case 0:
      return 'The dashboard is not answering. Run `swarm serve status` on the PC.';
    case 401:
    case 403:
      return 'This link is missing its access code. Open the dashboard from its full link.';
    case 404:
      return 'Not found. It may have been removed.';
    default:
      return `The dashboard had a problem (${err.status}).`;
  }
}
