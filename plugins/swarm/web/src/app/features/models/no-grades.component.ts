import { Component, computed, input } from '@angular/core';
import { NoticeComponent } from '../../ui/notice.component';

/** A screen of scores with no scores in it: how to get some. */
@Component({
  selector: 'swarm-no-grades',
  imports: [NoticeComponent],
  template: `<swarm-notice [heading]="heading()" [text]="text()"><code>swarm grade --init &lt;run folder&gt;</code></swarm-notice>`,
})
export class NoGradesComponent {
  readonly heading = input.required<string>();
  readonly why = input('');
  /** The kind of work chosen, if one is. */
  readonly domain = input.required<string>();
  readonly text = computed(() => `${this.why()} ${this.domain() ? 'Choose another kind of work above, or grade' : 'Grade'} a finished run with:`.trim());
}
