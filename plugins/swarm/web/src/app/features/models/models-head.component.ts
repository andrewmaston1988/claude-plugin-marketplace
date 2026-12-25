import { Component, computed, inject, input } from '@angular/core';
import { Router } from '@angular/router';
import { DomainSelectComponent } from '../../ui/domain-select.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { ModelScores, domainsOf } from './model-scores';
import { ScoresWaitComponent } from './scores-wait.component';

/** The top of every Models screen, and what stands in for the scores while there are none. */
@Component({
  selector: 'swarm-models-head',
  imports: [DomainSelectComponent, ScoresWaitComponent, SegSwitcherComponent],
  template: `
    <h1 class="page-title">Models</h1>
    <div class="tools">
      <swarm-seg-switcher [options]="tabs()" [activeIndex]="part()" />
      @if (!scores().off()) {
        <swarm-domain-select [domains]="domains()" [value]="scores().domain()" (valueChange)="choose($event)" />
      }
    </div>
    <swarm-scores-wait [scores]="scores()" />
  `,
  styles: `
    .tools { display: grid; gap: 10px; margin-bottom: 14px; }
    swarm-domain-select { margin-inline: var(--gutter); }
    @media (min-width: 68.75em) { .tools { grid-template-columns: 420px 260px; justify-content: space-between; align-items: end; } }
  `,
})
export class ModelsHeadComponent {
  private readonly router = inject(Router);
  /** Ranking, Skills or Trust, counted from 0. */
  readonly part = input.required<0 | 1 | 2>();
  readonly scores = input.required<ModelScores>();

  readonly domains = computed(() => domainsOf(this.scores()));
  readonly tabs = computed<SegOption[]>(() => {
    const domain = this.scores().domain();
    const queryParams = domain ? { domain } : null;
    return [
      { label: 'Ranking', value: 'ranking', link: ['/perf'], queryParams },
      { label: 'Skills', value: 'skills', link: ['/perf/coverage'], queryParams },
      { label: 'Trust', value: 'trust', link: ['/perf/reliability'], queryParams },
    ];
  });

  choose(domain: string): void {
    void this.router.navigate([], { queryParams: { domain: domain || null } });
  }
}
