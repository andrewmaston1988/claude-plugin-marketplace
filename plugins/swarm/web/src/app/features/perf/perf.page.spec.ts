import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { AnalyticsState } from '../../state/analytics.state';
import { PerfPage } from './perf.page';

describe('PerfPage', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('renders ranked models and hides superseded entries by default', () => {
    TestBed.configureTestingModule({
      imports: [PerfPage],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          useValue: { data: of({ tab: 'rank' }), paramMap: of(convertToParamMap({})) },
        },
      ],
    });
    const analytics = TestBed.inject(AnalyticsState);
    analytics.perf.set({
      grading: true,
      aspects: ['adherence'],
      overall: [
        { model: 'claude-opus-5-5', combined: 9.05, n: 60 },
        { model: 'old-model', combined: 7.1, n: 10, supersededBy: 'claude-opus-5-5' },
      ],
    });

    const fixture = TestBed.createComponent(PerfPage);
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('claude-opus-5-5');
    expect(text).not.toContain('old-model');
    expect(text).toContain('Show superseded');
    fixture.destroy();
  });
});
