import { ChangeDetectionStrategy, Component, inject, input, output } from '@angular/core';
import { PerfCell, ReliabilityRow } from '../../core/api/models';
import { LayoutService } from '../../core/layout/layout.service';
import { fmtMult, fmtScore } from '../../core/live/live-math';
import { CoinStackComponent } from '../../ui/coin-stack.component';
import { DomainSelectComponent } from '../../ui/domain-select.component';
import { ProviderChipComponent } from '../../ui/provider-chip.component';
import { TrophyBadgeComponent } from '../../ui/trophy-badge.component';
import { CoverageViewComponent } from './coverage-view.component';
import { OUTCOME_COLOR, OUTCOME_ORDER, outcomeVal, scorePct } from './perf-helpers';

export interface ModelDetailView {
  model: string;
  rank: number | null;
  rag: string | null;
  combined: number | null;
  providers: string[];
  total: number;
  completedPct: string;
  cost: {
    coins: number | null;
    provider: string;
    multiplier: number | null;
    onFrontier: boolean;
    measuredRequests: number | null;
  } | null;
  rel: ReliabilityRow | null;
  aspects: Array<{ aspect: string; weighted: number | null; n: number; provisional: boolean }>;
}

@Component({
  selector: 'swarm-model-detail',
  standalone: true,
  imports: [
    TrophyBadgeComponent,
    CoinStackComponent,
    ProviderChipComponent,
    CoverageViewComponent,
    DomainSelectComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './model-detail.component.html',
})
export class ModelDetailComponent {
  readonly layout = inject(LayoutService);
  readonly mv = input.required<ModelDetailView>();
  readonly domains = input<readonly string[]>([]);
  readonly domain = input<string>('');
  readonly coverage = input<{ aspects: string[]; models: string[]; cells: PerfCell[] } | null>(null);
  readonly domainChange = output<string>();
  readonly selectAspect = output<string>();
  readonly selectModel = output<string>();

  readonly outcomeOrder = OUTCOME_ORDER;
  readonly outcomeColor = OUTCOME_COLOR;
  readonly fmtScore = fmtScore;
  readonly fmtMult = fmtMult;
  readonly scorePct = scorePct;
  readonly outcomeVal = outcomeVal;
}
