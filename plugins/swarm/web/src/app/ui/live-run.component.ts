import { Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { RunSummary } from '../core/api/models';
import { countWords, stateCounts, summaryStatus } from '../core/live/agent-state';
import { PROVIDER_KEY, shortDur } from '../core/format';
import { runTitle } from '../core/names';
import { ChevronComponent } from './chevron.component';
import { ProviderChipComponent } from './provider-chip.component';
import { StateBarComponent } from './state-bar.component';
import { StateIconComponent } from './state-icon.component';

/** A running run: how it stands, and its agents where the page puts them between the tags. */
@Component({
  selector: 'swarm-live-run',
  imports: [RouterLink, ChevronComponent, ProviderChipComponent, StateBarComponent, StateIconComponent],
  template: `
    <section class="panel">
      <div class="head">
        <div class="top">
          <swarm-state-icon [tone]="status().tone" />
          <h2 class="lead">
            @if (open() === undefined) {
              <a class="title" [routerLink]="['/run', run().project, run().name]" [title]="run().name">{{ title() }}</a>
            } @else {
              <button type="button" class="title" [title]="run().name" [attr.aria-expanded]="open()" (click)="fold.emit()">{{ title() }}</button>
            }
          </h2>
          <span class="logos">
            @for (p of providers(); track p.name) { <swarm-provider-chip [provider]="p.name" [busy]="p.busy" [iconOnly]="true" /> }
          </span>
          <span class="time">{{ elapsed() }}<span class="vh"> so far</span></span>
          @if (open() !== undefined) { <swarm-chevron [open]="!!open()" /> }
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
