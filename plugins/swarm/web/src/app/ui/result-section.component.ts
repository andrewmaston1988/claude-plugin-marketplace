import { ChangeDetectionStrategy, Component, computed, forwardRef, input, linkedSignal } from '@angular/core';
import { Section } from '../core/results/read-result';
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
  private readonly name = computed(() => this.section().label);
  /** Follows the name, so the same list fetched again stays open. */
  readonly limit = linkedSignal({ source: this.name, computation: () => FIRST_SHOWN });
}
