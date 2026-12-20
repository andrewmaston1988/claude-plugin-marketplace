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
  template: `
    <div class="model-grid">
      <div class="model-hero">
        <div
          class="card mhero"
          [class.p1]="mv().rank === 1"
          [class.p2]="mv().rank === 2"
          [class.p3]="mv().rank === 3"
          [class.rag]="mv().rank !== null && mv().rank! > 3"
          [style.--rag]="mv().rag"
        >
          <div class="stats">
            <div class="figs">
              <div><label>graded</label><b>{{ mv().total }}</b></div>
              <div><label>completed</label><b>{{ mv().completedPct }}</b></div>
              <div><label>overall</label><b>{{ fmtScore(mv().combined) }}</b></div>
              <div class="cost">
                <swarm-coin-stack [coins]="mv().cost?.coins" [provider]="mv().cost?.provider" [scale]="0.25" />
              </div>
            </div>
            <div class="chipsl">
              @for (prov of mv().providers; track prov) {
                <swarm-provider-chip [provider]="prov" />
              }
              @if (mv().cost?.onFrontier) {
                <span class="vchip front">best value</span>
              }
            </div>
          </div>
          <div class="show">
            @if (mv().rank && mv().rank! <= 3) {
              <swarm-trophy-badge [position]="mv().rank!" [place]="mv().rank!" />
            } @else if (mv().rank) {
              <span class="no">{{ mv().rank }}</span>
            }
          </div>
        </div>
      </div>

      <div class="model-box model-aspects">
        <div class="section">
          <span>aspects</span>
          <span class="line"></span>
          @if (domains().length > 0) {
            <span class="secsel">
              <swarm-domain-select [domains]="domains()" [value]="domain()" (valueChange)="domainChange.emit($event)" />
            </span>
          }
        </div>
        <div class="aspects">
          @for (a of mv().aspects; track a.aspect) {
            <div class="arow" [class.none]="a.weighted == null" (click)="selectAspect.emit(a.aspect)">
              <span class="alabel">{{ a.aspect }}</span>
              <div class="bar" [class.prov]="a.provisional">
                <span [style.width.%]="scorePct(a.weighted)"></span>
              </div>
              <span class="aval">{{ fmtScore(a.weighted) }} <small>n={{ a.n }}</small></span>
            </div>
          }
        </div>
      </div>

      @if (mv().rel; as rel) {
        <div class="model-box model-reliability">
          <div class="section"><span>reliability</span><span class="line"></span></div>
          <div class="chips mrel">
            @for (o of outcomeOrder; track o) {
              <span class="chip"><i class="dot" [style.background]="outcomeColor[o]"></i>{{ o }} {{ outcomeVal(rel, o) }}</span>
            }
          </div>
          <ul class="rank" style="margin-top: 8px">
            <li class="row">
              <div class="body" style="padding-left: 0">
                <div class="head">
                  <span class="name">{{ mv().model }}</span>
                  <span class="val">{{ rel.total }}</span>
                </div>
                <div class="bar" style="height: 6px; border-radius: 3px">
                  @for (o of outcomeOrder; track o) {
                    @if (outcomeVal(rel, o) > 0) {
                      <span [style.flex]="outcomeVal(rel, o)" [style.background]="outcomeColor[o]"></span>
                    }
                  }
                </div>
              </div>
            </li>
          </ul>
        </div>
      }

      @if (layout.isDesktop()) {
        <div class="model-box">
          <div class="section"><span>cost</span><span class="line"></span></div>
          <div class="model-cost-value">{{ fmtMult(mv().cost?.multiplier) }}</div>
          <div class="model-cost-evidence">
            provider: {{ mv().cost?.provider ?? '—' }}
            @if (mv().cost?.measuredRequests != null) { · {{ mv().cost!.measuredRequests }} reqs }
            @if (mv().cost?.onFrontier) { · best value }
          </div>
        </div>
      }

      @if (coverage(); as cov) {
        <div class="model-box model-coverage">
          <div class="section"><span>coverage</span><span class="line"></span></div>
          <swarm-coverage-view
            [aspects]="cov.aspects"
            [models]="[mv().model]"
            [cells]="cov.cells"
            (selectAspect)="selectAspect.emit($event)"
            (selectModel)="selectModel.emit($event)"
          />
        </div>
      }
    </div>
  `,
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
