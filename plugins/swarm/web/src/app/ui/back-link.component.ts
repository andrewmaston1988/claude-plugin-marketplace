import { Component } from '@angular/core';

/** The link at the top of a page to the page it belongs to. */
@Component({
  selector: 'a[swarmBack]',
  template: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3L5 8l5 5" /></svg><ng-content />`,
  styles: `
    :host { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: 40px; color: var(--muted); }
    svg { flex: none; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; }
  `,
})
export class BackLinkComponent {}
