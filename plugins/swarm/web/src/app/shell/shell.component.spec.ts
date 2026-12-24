import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { EMPTY } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { LayoutService } from '../core/layout/layout.service';
import { SseService } from '../core/live/sse.service';
import { ShellComponent } from './shell.component';

@Component({ template: 'here' })
class HereComponent {}

describe('ShellComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  const open = async (url: string) => {
    TestBed.configureTestingModule({
      imports: [ShellComponent],
      providers: [
        provideRouter([{ path: '**', component: HereComponent }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: LayoutService, useValue: { isDesktop: signal(true) } },
        { provide: SseService, useValue: { state: signal('live'), connect: () => {}, events$: EMPTY, reconnected$: EMPTY } },
      ],
    });
    const router = TestBed.inject(Router);
    // As in a browser: the address is already being opened when the frame first draws.
    const opening = router.navigateByUrl(url);
    const fixture = TestBed.createComponent(ShellComponent);
    fixture.detectChanges();
    TestBed.tick();
    await opening;
    TestBed.tick();
    await new Promise((r) => setTimeout(r));
    fixture.destroy();
    return router.url;
  };

  it('keeps a direct link to a run on desktop', async () => {
    expect(await open('/run/demo/one')).toBe('/run/demo/one');
  });

  it('sends the desktop home page to the overview', async () => {
    expect(await open('/')).toBe('/overview');
  });
});
