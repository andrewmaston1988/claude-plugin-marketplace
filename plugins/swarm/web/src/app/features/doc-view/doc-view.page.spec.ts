import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { EMPTY } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../../app.routes';
import { RunDetail } from '../../core/api/models';
import { ThemeService } from '../../core/layout/theme.service';
import { SseService } from '../../core/live/sse.service';

describe('Digest and Report', () => {
  const watched: { fire: () => void; stopped: boolean; on?: Element }[] = [];
  /** jsdom reports a frame of its own as loaded; only `arrive` may say so here. */
  const onlyMine = (e: Event) => e.isTrusted && e.target instanceof HTMLIFrameElement && e.stopImmediatePropagation();
  afterEach(() => document.removeEventListener('load', onlyMine, true));
  beforeEach(() => {
    document.addEventListener('load', onlyMine, true);
    watched.length = 0;
    vi.stubGlobal('ResizeObserver', class {
      private readonly mine = { fire: () => this.changed(), stopped: false, on: undefined as Element | undefined };
      constructor(private readonly changed: () => void) { watched.push(this.mine); }
      observe(el: Element) { Object.assign(this.mine, { stopped: false, on: el }); }
      disconnect() { this.mine.stopped = true; }
    });
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes, withComponentInputBinding()),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SseService, useValue: { state: signal('live'), connect: () => {}, events$: EMPTY, reconnected$: EMPTY } },
      ],
    });
  });

  const open = async (kind: string, run: Partial<RunDetail>) => {
    const harness = await RouterTestingHarness.create(`/run/a/b/${kind}`);
    TestBed.inject(HttpTestingController).expectOne('/api/runs/a/b').flush({ project: 'a', name: 'b', startedMs: 1, finishedMs: 2, tasks: [{ id: 'x', state: 'ok' }], ...run });
    await harness.fixture.whenStable();
    harness.detectChanges();
    const el = harness.routeNativeElement!.parentElement!;
    const frame = () => el.querySelector('iframe');
    /** What the server sent, at a height; null where the browser shows its own error page. */
    const arrive = (type: string | null, url = 'http://x/api') => {
      const doc = document.implementation.createHTMLDocument();
      Object.defineProperty(doc, 'contentType', { value: type });
      Object.defineProperty(doc, 'URL', { value: url });
      doc.documentElement.getBoundingClientRect = () => ({ height: doc.documentElement.dataset['theme'] ? 899.4 : 700 }) as DOMRect;
      Object.defineProperty(frame()!, 'contentDocument', { value: type ? doc : null, configurable: true });
      frame()!.dispatchEvent(new Event('load'));
      harness.detectChanges();
      return doc.documentElement;
    };
    return { harness, el, frame, arrive, url: () => TestBed.inject(Router).url, switches: () => [...el.querySelectorAll('nav a')].map((a) => a.textContent!.trim()) };
  };

  it('opens the document its address names, in a frame that may not run scripts', async () => {
    const page = await open('report', { digestPath: 'd', reportPath: 'r' });
    expect(page.frame()!.getAttribute('src')).toMatch(/^\/api\/runs\/a\/b\/report/);
    expect(page.frame()!.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(page.frame()!.title).toBe('Report');
  });

  it('shows no frame when the run has no digest', async () => {
    const page = await open('digest', {});
    expect(page.frame()).toBeNull();
    expect(page.el.querySelector('h2')!.textContent).toBe('No digest');
    expect(page.url()).toBe('/run/a/b/digest');
  });

  it('says a running run will still write one', async () => {
    const page = await open('digest', { finishedMs: null, tasks: [{ id: 'x', state: 'running' }] as RunDetail['tasks'] });
    expect(page.el.querySelector('h2')!.textContent).toBe('No digest yet');
    page.harness.fixture.destroy();
  });

  it('offers the switch only when there are both', async () => {
    expect((await open('digest', { digestPath: 'd', reportPath: 'r' })).switches()).toEqual(['Digest', 'Report']);
  });

  it('offers no switch when there is one', async () => {
    expect((await open('digest', { digestPath: 'd' })).switches()).toEqual([]);
  });

  it('opens the report when there is no digest', async () => {
    const page = await open('digest', { reportHtmlPath: 'r' });
    expect(page.url()).toBe('/run/a/b/report');
    expect(page.frame()!.getAttribute('src')).toContain('/report');
  });

  it('goes back to its run', async () => {
    const page = await open('digest', { digestPath: 'd' });
    expect(page.el.querySelector('[swarmBack]')!.getAttribute('href')).toBe('/run/a/b');
  });

  it('shows the page once it has the theme and its full height, and keeps both up to date', async () => {
    const page = await open('digest', { digestPath: 'd' });
    expect(page.el.querySelector('swarm-skeleton')).not.toBeNull();
    expect(page.frame()!.classList).not.toContain('open');
    page.arrive('text/html', 'about:blank');
    expect(page.el.querySelector('swarm-skeleton')).not.toBeNull();
    const root = page.arrive('text/html');
    expect(page.el.querySelector('swarm-skeleton')).toBeNull();
    expect(page.frame()!.classList).toContain('open');
    expect([root.dataset['theme'], page.frame()!.style.height]).toEqual(['dark', '900px']);
    TestBed.inject(ThemeService).theme.set('light');
    page.harness.detectChanges();
    expect(root.dataset['theme']).toBe('light');
    root.getBoundingClientRect = () => ({ height: 1400 }) as DOMRect;
    expect(watched.at(-1)!.on).toBe(page.frame());
    watched.at(-1)!.fire();
    await new Promise((r) => requestAnimationFrame(r));
    expect(page.frame()!.style.height).toBe('1400px');
    page.harness.fixture.destroy();
    expect(watched.at(-1)!.stopped).toBe(true);
  });

  it.each(['application/json', null])('offers another try when what arrives is no page (%s)', async (type) => {
    const page = await open('digest', { digestPath: 'd' });
    page.arrive(type);
    expect(page.frame()).toBeNull();
    expect(page.el.querySelector('h2')!.textContent).toBe('Could not open the digest');
    page.el.querySelector<HTMLButtonElement>('button')!.click();
    page.harness.detectChanges();
    expect(page.frame()).not.toBeNull();
  });
});
