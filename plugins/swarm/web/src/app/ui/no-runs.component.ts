import { Component, inject, input } from '@angular/core';
import { EstateState } from '../state/estate.state';
import { NoticeComponent } from './notice.component';

/** Stands in for the list of runs: it could not be loaded, or there are none yet. */
@Component({
  selector: 'swarm-no-runs',
  imports: [NoticeComponent],
  styles: `code { font-family: var(--mono); }`,
  template: `
    @if (estate.error(); as error) {
      <swarm-notice heading="Could not load the runs" [text]="error" action="Try again" [page]="page()" (act)="estate.refresh()" />
    } @else {
      <swarm-notice heading="No runs yet" text="A run shows here within a few seconds of starting. Start one with:" [page]="page()"><code>swarm run &lt;manifest&gt;</code></swarm-notice>
    }
  `,
})
export class NoRunsComponent {
  readonly estate = inject(EstateState);
  readonly page = input(false);
}
