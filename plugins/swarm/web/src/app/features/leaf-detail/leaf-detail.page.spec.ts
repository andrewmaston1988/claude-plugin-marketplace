import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { LeafDetailPage } from './leaf-detail.page';

describe('LeafDetailPage', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('shows the state of an agent that has no saved file yet, and a way back', async () => {
    TestBed.configureTestingModule({
      imports: [LeafDetailPage],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ project: 'demo', name: 'run-1', id: 'leaf-1' })), queryParamMap: of(convertToParamMap({ view: 'template' })) } },
      ],
    });
    const fixture = TestBed.createComponent(LeafDetailPage);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne('/api/runs/demo/run-1').flush({
      project: 'demo',
      name: 'run-1',
      startedMs: 1000,
      tasks: [{ id: 'leaf-1', state: 'running', depth: 0, provider: 'claude', model: 'claude-sonnet-5-5' }],
    });
    fixture.detectChanges();
    http.expectOne('/api/runs/demo/run-1/leaves/leaf-1').flush('not found', { status: 404, statusText: 'Not Found' });
    await Promise.resolve();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Working');
    expect(text).toContain('Back to Run');
    expect(fixture.nativeElement.querySelector('.back').getAttribute('href')).toBe('/run/demo/run-1?agent=leaf-1&view=template');
    expect(text).not.toContain('Could not load');
    fixture.destroy();
  });
});
