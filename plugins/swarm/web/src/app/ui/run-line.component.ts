import { Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { RunSummary } from '../core/api/models';
import { countWords, stateCounts, summaryStatus } from '../core/live/agent-state';
import { fmtTok, shortDur, whenText } from '../core/format';
import { runEndMs } from '../core/live/live-math';
import { runTitle } from '../core/names';
import { StateBarComponent } from './state-bar.component';
import { StateIconComponent } from './state-icon.component';

/** One run in a list: a table row where `table` is set and the host is a `tr`, else two lines. */
@Component({
  selector: 'swarm-run-line, tr[swarm-run-line]',
  imports: [RouterLink, StateBarComponent, StateIconComponent],
  templateUrl: './run-line.component.html',
  styleUrl: './run-line.component.scss',
})
export class RunLineComponent {
  readonly run = input.required<RunSummary>();
  readonly nowMs = input.required<number>();
  readonly table = input(false);
  /** Name the project, where runs of several are listed together. */
  readonly showProject = input(false);

  readonly title = computed(() => runTitle(this.run().name));
  readonly link = computed(() => ['/run', this.run().project, this.run().name]);
  /** The first thing to read, where there is one. */
  readonly doc = computed(() => {
    if (this.run().hasDigest) return { label: 'Digest', link: [...this.link(), 'digest'] };
    return this.run().hasReport ? { label: 'Report', link: [...this.link(), 'report'] } : null;
  });
  /** Runs made before swarm changed its folder; two of one name can only be told apart by this. */
  readonly folder = computed(() => (this.run().rootLabel && this.run().rootLabel !== 'output' ? `in the ${this.run().rootLabel} folder` : ''));
  readonly status = computed(() => summaryStatus(this.run()));
  readonly counts = computed(() => stateCounts(this.run().byState, !!(this.run().stopped || this.run().aborted)));
  readonly words = computed(() => countWords(this.counts()));
  readonly side = computed(() => {
    if (this.showProject()) return this.run().groupLabel ?? this.run().project;
    const n = this.run().leaves ?? this.run().total ?? 0;
    return `${n} agent${n === 1 ? '' : 's'}`;
  });

  private readonly endMs = computed(() => runEndMs(this.run()));
  /** Text, so the clock that ticks each second redraws nothing. */
  readonly ended = computed(() => {
    const end = this.endMs();
    const { word } = this.status();
    return end ? `${word}, ${whenText(end, this.nowMs())}` : `${word}. Last sign of life ${whenText(this.run().mtimeMs, this.nowMs())}`;
  });
  readonly took = computed(() => {
    const [start, end] = [this.run().startedMs, this.endMs()];
    return start && end ? shortDur(end - start) : '–';
  });
  readonly tokens = computed(() => fmtTok(this.run().tokens));
}
