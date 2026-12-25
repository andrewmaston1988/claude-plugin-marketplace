import { ChangeDetectionStrategy, Component, forwardRef, input, linkedSignal } from '@angular/core';
import { Section, splitLead } from '../core/results/read-result';
import { ProseComponent } from './prose.component';

const FIRST_SHOWN = 12;

@Component({
  selector: 'swarm-result-section',
  standalone: true,
  imports: [ProseComponent, forwardRef(() => ResultSectionComponent)],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './result-section.component.html',
  styleUrl: './result-section.component.scss',
})
export class ResultSectionComponent {
  readonly section = input.required<Section>();
  readonly lead = splitLead;
  readonly fileName = (where: string) => where.split(/[\\/]/).pop() ?? where;
  readonly limit = linkedSignal({ source: this.section, computation: () => FIRST_SHOWN });
}
