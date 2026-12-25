import { Component, input } from '@angular/core';
import { NoticeComponent } from '../../ui/notice.component';
import { SkeletonComponent } from '../../ui/skeleton.component';
import { ModelScores } from './model-scores';

/** What stands in for the scores while there are none. */
@Component({
  selector: 'swarm-scores-wait',
  imports: [NoticeComponent, SkeletonComponent],
  template: `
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
  styles: `code { font-family: var(--mono); font-size: 14px; }`,
})
export class ScoresWaitComponent {
  readonly scores = input.required<ModelScores>();
}
