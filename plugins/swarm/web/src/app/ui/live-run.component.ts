import { Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { RunSummary } from '../core/api/models';
import { countWords, stateCounts, summaryStatus } from '../core/live/agent-state';
import { PROVIDER_KEY, shortDur } from '../core/live/live-math';
import { runTitle } from '../core/names';
import { ProviderChipComponent } from './provider-chip.component';
import { StateBarComponent } from './state-bar.component';
import { StateIconComponent } from './state-icon.component';

/** A running run: how it stands, and its agents where the page puts them between the tags. */
@Component({
  selector: 'swarm-live-run',
  imports: [RouterLink, ProviderChipComponent, StateBarComponent, StateIconComponent],
  template: `
    <section class="panel">
      <div class="head">
        <div class="top">
          <swarm-state-icon [tone]="status().tone" />
          <h2>
            @if (open() === undefined) {
              <a class="whole" [routerLink]="['/run', run().project, run().name]" [title]="run().name">{{ title() }}</a>
            } @else {
              <button type="button" class="whole" [title]="run().name" [attr.aria-expanded]="open()" (click)="fold.emit()">{{ title() }}</button>
            }
          </h2>
          <span class="logos">
            @for (p of providers(); track p.name) { <swarm-provider-chip [provider]="p.name" [busy]="p.busy" [iconOnly]="true" /> }
          </span>
          <span class="time">{{ elapsed() }}<span class="vh"> so far</span></span>
          @if (open() !== undefined) {
            <svg class="fold" viewBox="0 0 16 16" aria-hidden="true"><path [attr.d]="open() ? 'M3 6l5 5 5-5' : 'M6 3l5 5-5 5'" /></svg>
          }
        </div>
        <swarm-state-bar [counts]="counts()" />
        <p class="sub"><span>{{ words() }}</span>&ngsp;<span class="project">{{ run().groupLabel ?? run().project }}</span></p>
      </div>
      <ng-content />
    </section>
  `,
  styleUrl: './live-run.component.scss',
})
export class LiveRunComponent {
  readonly run = input.required<RunSummary>();
  readonly nowMs = input.required<number>();

  /** Set where the panel folds. Then pressing it folds, and elsewhere it opens the run. */
  readonly open = input<boolean>();
  readonly fold = output<void>();

  readonly title = computed(() => runTitle(this.run().name));
  readonly status = computed(() => summaryStatus(this.run()));
  readonly counts = computed(() => stateCounts(this.run().byState, false));
  readonly words = computed(() => countWords(this.counts()));
  readonly elapsed = computed(() => shortDur(this.nowMs() - this.run().startedMs));
  readonly providers = computed(() => {
    const working = new Set(this.run().providersRunning?.map(PROVIDER_KEY));
    return (this.run().providers ?? []).map((name) => ({ name, busy: working.has(PROVIDER_KEY(name)) }));
  });
}
