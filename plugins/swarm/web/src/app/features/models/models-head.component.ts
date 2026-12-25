import { Component, computed, inject, input } from '@angular/core';
import { Router } from '@angular/router';
import { DomainSelectComponent } from '../../ui/domain-select.component';
import { NoticeComponent } from '../../ui/notice.component';
import { SegOption, SegSwitcherComponent } from '../../ui/seg-switcher.component';
import { SkeletonComponent } from '../../ui/skeleton.component';
import { ModelScores } from './model-scores';

/** The top of every Models screen, and what stands in for the scores while there are none. */
@Component({
  selector: 'swarm-models-head',
  imports: [DomainSelectComponent, NoticeComponent, SegSwitcherComponent, SkeletonComponent],
  template: `
    <h1 class="page-title">Models</h1>
    <div class="tools">
      <swarm-seg-switcher [options]="tabs()" [activeIndex]="part()" />
      @if (!scores().off()) {
        <swarm-domain-select [domains]="domains()" [value]="scores().domain()" (valueChange)="choose($event)" />
      }
    </div>
    @if (scores().off()) {
      <swarm-notice heading="Scores are switched off" text="Agents are not graded, so there is nothing to compare. To switch grading on, set this in ~/.swarm/config.json:"><code>"grading": {{ '{' }} "enabled": true {{ '}' }}</code></swarm-notice>
    } @else if (!scores().perf()) {
      @if (scores().error(); as error) {
        <swarm-notice heading="Could not load the scores" [text]="error" action="Try again" (act)="scores().retry()" />
      } @else {
        <section class="panel"><swarm-skeleton label="Loading the scores" [count]="8" /></section>
      }
    }
  `,
  styles: `
    .tools { display: grid; gap: 10px; margin-bottom: 14px; }
    swarm-domain-select { margin-inline: var(--gutter); }
    code { font-family: var(--mono); font-size: 14px; }
    @media (min-width: 68.75em) { .tools { grid-template-columns: 420px 260px; justify-content: space-between; align-items: end; } }
  `,
})
export class ModelsHeadComponent {
  private readonly router = inject(Router);
  /** Ranking, Skills or Trust, counted from 0. */
  readonly part = input.required<0 | 1 | 2>();
  readonly scores = input.required<ModelScores>();

  readonly domains = computed(() => {
    const domain = this.scores().domain();
    const known = this.scores().perf()?.domains ?? [];
    return domain && !known.includes(domain) ? [domain, ...known] : known;
  });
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
