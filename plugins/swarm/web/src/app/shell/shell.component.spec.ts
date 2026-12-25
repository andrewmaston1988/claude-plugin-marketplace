import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationStart, Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { EMPTY } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app.routes';
import { LayoutService } from '../core/layout/layout.service';
import { SseService } from '../core/live/sse.service';
import { EstateState } from '../state/estate.state';
import { stubBlobAddress } from '../testing/blob-address';
import { ShellComponent } from './shell.component';

describe('ShellComponent with the real routes', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }));

  const open = async (url: string, desktop = true) => {
    TestBed.configureTestingModule({
      imports: [ShellComponent],
      providers: [
        provideRouter(routes, withComponentInputBinding()),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: LayoutService, useValue: { isDesktop: signal(desktop) } },
        { provide: SseService, useValue: { state: signal('live'), connect: () => {}, events$: EMPTY, reconnected$: EMPTY } },
      ],
    });
    const router = TestBed.inject(Router);
    let navigations = 0;
    router.events.subscribe((e) => (navigations += e instanceof NavigationStart ? 1 : 0));
    const fixture = TestBed.createComponent(ShellComponent);
    fixture.detectChanges();
    const go = async (to: string) => {
      await router.navigateByUrl(to);
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r));
      fixture.detectChanges();
    };
    // As in a browser: the address is already being opened when the frame first draws.
    await go(url);
    const el: HTMLElement = fixture.nativeElement;
    return {
      go,
      fixture,
      http: TestBed.inject(HttpTestingController),
      view: () => TestBed.inject(EstateState).activeView(),
      seen: () => ({
        url: router.url,
        page: el.querySelector('router-outlet')?.nextElementSibling?.localName,
        menu: el.querySelector('nav a[aria-current="page"] span')?.textContent,
        navigations,
      }),
    };
  };

  it.each([true, false])('opens the overview from the empty address in one navigation (desktop: %s)', async (desktop) => {
    const app = await open('/', desktop);
    expect(app.seen()).toEqual({ url: '/overview', page: 'swarm-overview-page', menu: 'Overview', navigations: 1 });
    expect(app.view()).toEqual({ name: 'overview', run: null });
    app.fixture.destroy();
  });

  it.each([
    ['/overview', '/overview', 'swarm-overview-page', 'Overview', 'overview'],
    ['/runs', '/runs', 'swarm-runs-page', 'Runs', 'runs'],
    ['/run/a/b', '/run/a/b', 'swarm-run-detail-page', 'Runs', 'run'],
    ['/run/a/b/leaf/c', '/run/a/b/leaf/c', 'swarm-leaf-detail-page', 'Runs', 'leaf'],
    ['/run/a/b/node/c', '/run/a/b', 'swarm-run-detail-page', 'Runs', 'run'],
    ['/run/a/b/digest', '/run/a/b/digest', 'swarm-doc-view-page', 'Runs', 'digest'],
    ['/run/a/b/report', '/run/a/b/report', 'swarm-doc-view-page', 'Runs', 'report'],
    ['/perf', '/perf', 'swarm-ranking-page', 'Models', 'perf'],
    ['/perf/coverage', '/perf/coverage', 'swarm-skills-page', 'Models', 'perf'],
    ['/perf/reliability', '/perf/reliability', 'swarm-trust-page', 'Models', 'perf'],
    ['/perf/leaders', '/perf/coverage', 'swarm-skills-page', 'Models', 'perf'],
    ['/perf/aspect/depth', '/perf/aspect/depth', 'swarm-skill-page', 'Models', 'perf'],
    ['/perf/model/x', '/perf/model/x', 'swarm-model-page', 'Models', 'perf'],
    ['/perf/cost', '/cost', 'swarm-cost-page', 'Cost', 'cost'],
    ['/cost/ollama', '/cost/ollama', 'swarm-cost-page', 'Cost', 'cost'],
    ['/usage', '/usage', 'swarm-usage-page', 'Allowance', 'usage'],
    ['/usage/week', '/usage', 'swarm-usage-page', 'Allowance', 'usage'],
    ['/nothing', '/overview', 'swarm-overview-page', 'Overview', 'overview'],
  ])('opens %s', async (from, url, page, menu, screen) => {
    const app = await open(from);
    expect(app.seen()).toEqual({ url, page, menu, navigations: 1 });
    expect(app.view()).toEqual({ name: screen, run: from.startsWith('/run/') ? 'b' : null });
    expect(app.fixture.nativeElement.querySelectorAll('h1').length).toBeLessThanOrEqual(1);
    app.fixture.destroy();
  });

  it('announces a finished run from a box that is always there, and leaves the button a button', async () => {
    const app = await open('/runs');
    const el: HTMLElement = app.fixture.nativeElement;
    const box = el.querySelector('[role="status"]:not(.lost)')!;
    expect(box.textContent!.trim()).toBe('');
    TestBed.inject(EstateState).toast.set('Run finished: Tidy up');
    app.fixture.detectChanges();
    const button = box.querySelector('button')!;
    expect([button.textContent, button.getAttribute('role')]).toEqual(['Run finished: Tidy up', null]);
    button.click();
    app.fixture.detectChanges();
    expect(box.querySelector('button')).toBeNull();
    app.fixture.destroy();
  });

  it('follows the address from one run to another', async () => {
    const app = await open('/run/a/b');
    app.http.expectOne('/api/runs/a/b');
    await app.go('/run/a/c');
    app.http.expectOne('/api/runs/a/c');
    app.fixture.destroy();
  });

  it("keeps the title slider's view apart from the route's screen", async () => {
    stubBlobAddress();
    const app = await open('/run/a/b');
    await app.go('/run/a/b?view=template');
    expect(app.seen().menu).toBe('Runs');
    app.http.expectOne('/api/runs/a/b').flush({ project: 'a', name: 'b', startedMs: 1, tasks: [] });
    app.http.expectOne((q) => q.url.startsWith('/api/runs/a/b/template')).flush({ title: 'Board', html: '<p>x</p>', reads: [] });
    await app.go('/run/a/b?view=template');
    expect(app.fixture.nativeElement.querySelector('swarm-template-frame')).not.toBeNull();
    await app.go('/run/a/b');
    expect(app.fixture.nativeElement.querySelector('swarm-template-frame')).toBeNull();
    app.fixture.destroy();
  });
});
