import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { RunDetailPage } from './run-detail.page';

describe('RunDetailPage', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('renders banner, waves, and task rows from run detail API', () => {
    TestBed.configureTestingModule({
      imports: [RunDetailPage],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: of(convertToParamMap({ project: 'demo', name: 'run-1' })),
            queryParamMap: of(convertToParamMap({})),
          },
        },
      ],
    });

    const fixture = TestBed.createComponent(RunDetailPage);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne('/api/runs/demo/run-1').flush({
      project: 'demo',
      name: 'run-1',
      startedMs: 1000,
      finishedMs: 5000,
      tasks: [{ id: 'walk-0', state: 'ok', depth: 0, provider: 'claude', model: 'claude-sonnet-5-5' }],
      totals: { byState: { ok: 1 } },
    });
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Completed');
    expect(text).toContain('walk-0');
    fixture.destroy();
  });
});
