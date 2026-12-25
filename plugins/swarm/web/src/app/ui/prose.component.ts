import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input } from '@angular/core';
import { readProse } from '../core/results/read-prose';

@Component({
  selector: 'swarm-prose',
  imports: [NgTemplateOutlet],
  templateUrl: './prose.component.html',
  styleUrl: './prose.component.scss',
})
export class ProseComponent {
  readonly text = input.required<string>();
  readonly blocks = computed(() => readProse(this.text()));
}
