import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TROPHY_METALS } from '../ui/trophy-badge.component';

/** The coin and trophy drawings, defined once for every `<use href="#coin">` on the page. */
@Component({
  selector: 'swarm-art-defs',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './art-defs.component.html',
})
export class ArtDefsComponent {
  readonly trophyMetals = (['gold', 'silver', 'bronze'] as const).map((name) => {
    const c = TROPHY_METALS[name];
    return {
      name,
      c,
      metalStops: [0, 0.18, 0.35, 0.58, 0.78, 1].map((offset, i) => ({ offset, color: c.metal[i] })),
      faceStops: [0, 0.35, 1].map((offset, i) => ({ offset, color: c.face[i] })),
    };
  });
}
