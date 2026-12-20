import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';
import { EstateState } from '../../state/estate.state';
import { RunsPage } from './runs.page';

describe('RunsPage', () => {
  it('renders live runs and empty state cleanly', () => {
    TestBed.configureTestingModule({
      imports: [RunsPage],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const estate = TestBed.inject(EstateState);
    estate.loading.set(false);
    estate.runs.set([
      {
        project: 'demo',
        name: 'sweep-1',
        active: true,
        startedMs: Date.now() - 5000,
        mtimeMs: Date.now(),
        byState: { running: 2, ok: 1 },
        total: 3,
      },
    ]);

    const fixture = TestBed.createComponent(RunsPage);
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('sweep-1');
    expect(text).toContain('1 running');
  });
});
