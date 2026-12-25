import { Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { RunSummary } from '../../core/api/models';
import { countWords, stateCounts, summaryStatus } from '../../core/live/agent-state';
import { PROVIDER_KEY, shortDur } from '../../core/live/live-math';
import { runTitle } from '../../core/names';
import { ProviderChipComponent } from '../../ui/provider-chip.component';
import { StateBarComponent } from '../../ui/state-bar.component';
import { StateIconComponent } from '../../ui/state-icon.component';

@Component({
  selector: 'swarm-live-run',
  imports: [RouterLink, ProviderChipComponent, StateBarComponent, StateIconComponent],
  template: `
    <section class="panel">
      <div class="top">
        <swarm-state-icon [tone]="status().tone" />
        <h2><a [routerLink]="['/run', run().project, run().name]" [title]="run().name">{{ title() }}</a></h2>
        <span class="logos">
          @for (p of providers(); track p.name) { <swarm-provider-chip [provider]="p.name" [busy]="p.busy" [iconOnly]="true" /> }
        </span>
        <span class="time">{{ elapsed() }}<span class="vh"> so far</span></span>
      </div>
      <swarm-state-bar [counts]="counts()" />
      <p class="sub"><span>{{ words() }}</span>&ngsp;<span class="project">{{ run().groupLabel ?? run().project }}</span></p>
    </section>
  `,
  styleUrl: './live-run.component.scss',
})
export class LiveRunComponent {
  readonly run = input.required<RunSummary>();
  readonly nowMs = input.required<number>();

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
