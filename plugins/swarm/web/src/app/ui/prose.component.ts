import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { readProse } from '../core/results/read-prose';

@Component({
  selector: 'swarm-prose',
  standalone: true,
  imports: [NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './prose.component.html',
  styleUrl: './prose.component.scss',
})
export class ProseComponent {
  readonly text = input.required<string>();
  readonly blocks = computed(() => readProse(this.text()));
}
