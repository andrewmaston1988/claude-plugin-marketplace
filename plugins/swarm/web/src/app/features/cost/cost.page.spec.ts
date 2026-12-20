import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { AnalyticsState } from '../../state/analytics.state';
import { CostPage } from './cost.page';

describe('CostPage', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('renders best-value hero and provider cost rows', () => {
    TestBed.configureTestingModule({
      imports: [CostPage],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          useValue: { paramMap: of(convertToParamMap({})) },
        },
      ],
    });
    const analytics = TestBed.inject(AnalyticsState);
    analytics.cost.set({
      grading: true,
      sections: [
        {
          provider: 'claude',
          hasGraded: true,
          allUnmeasured: false,
          best: {
            model: 'claude-sonnet-5-5',
            weighted: 8.8,
            multiplier: 1,
            coins: 1,
            scorePctOfLead: 98,
            claim: "98% of claude-opus-5-5's score at 20% of its cost",
          },
          rows: [
            { provider: 'claude', model: 'claude-sonnet-5-5', value: 3, multiplier: 1, coins: 1, weighted: 8.8, n: 50, provisional: false, unmeasured: false, onFrontier: true, measuredRequests: 50, evidence: 'rate-card' },
            { provider: 'claude', model: 'claude-opus-5-5', value: 15, multiplier: 5, coins: 5, weighted: 9.0, n: 50, provisional: false, unmeasured: false, onFrontier: true, measuredRequests: 50, evidence: 'rate-card' },
          ],
        },
      ],
    });

    const fixture = TestBed.createComponent(CostPage);
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('best value');
    expect(text).toContain('claude-sonnet-5-5');
    expect(text).toContain('claude-opus-5-5');
    fixture.destroy();
  });
});
