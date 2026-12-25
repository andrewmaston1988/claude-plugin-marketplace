import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it } from 'vitest';
import { AnalyticsState } from '../../state/analytics.state';
import { EstateState } from '../../state/estate.state';
import { OverviewPage } from './overview.page';

describe('OverviewPage', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    localStorage.clear();
  });

  it('renders live runs, recent finished runs, and usage and cost once opened', () => {
    TestBed.configureTestingModule({
      imports: [OverviewPage],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const estate = TestBed.inject(EstateState);
    const analytics = TestBed.inject(AnalyticsState);
    estate.loading.set(false);
    estate.runs.set([
      { project: 'demo', name: 'live-1', active: true, startedMs: Date.now() - 4000, mtimeMs: Date.now(), byState: { running: 1 }, leaves: 1 },
      { project: 'demo', name: 'done-1', active: false, startedMs: 100, mtimeMs: 200, finishedMs: 200, byState: { ok: 2 }, leaves: 2 },
    ]);
    analytics.usage.set({ usages: [{ provider: 'claude', state: 'ok', limits: [{ kind: 'weekly_all', percent: 20 }] }] });

    const fixture = TestBed.createComponent(OverviewPage);
    fixture.detectChanges();
    const text = () => fixture.nativeElement.textContent as string;
    expect(text()).toContain('Live');
    expect(text()).toContain('Done');
    expect(text()).not.toContain('80%');
    fixture.nativeElement.querySelector('.ovtoggle').click();
    fixture.detectChanges();
    expect(text()).toContain('80%');
    fixture.destroy();
  });
});
