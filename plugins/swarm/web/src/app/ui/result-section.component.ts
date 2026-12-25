import { Component, computed, forwardRef, input, linkedSignal } from '@angular/core';
import { Section } from '../core/results/read-result';
import { ProseComponent } from './prose.component';

const FIRST_SHOWN = 12;

@Component({
  selector: 'swarm-result-section',
  imports: [ProseComponent, forwardRef(() => ResultSectionComponent)],
  templateUrl: './result-section.component.html',
  styleUrl: './result-section.component.scss',
})
export class ResultSectionComponent {
  readonly section = input.required<Section>();
  private readonly name = computed(() => this.section().label);
  /** Follows the name, so the same list fetched again stays open. */
  readonly limit = linkedSignal({ source: this.name, computation: () => FIRST_SHOWN });
  readonly lines = computed(() => this.section().lines.slice(0, this.limit()));
  readonly entries = computed(() => this.section().entries.slice(0, this.limit()));
}
