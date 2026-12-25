import { readFileSync } from 'node:fs';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeService } from '../core/layout/theme.service';
import { FRAME_POLICY, PAGE_VARIABLES, framePage } from '../core/template/frame-page';
import { stubBlobAddress } from '../testing/blob-address';
import { TemplateFrameComponent } from './template-frame.component';

const template = { title: 'Review', html: '<title>Review</title>', reads: ['a', 'b'] };
const run = (b: object = { state: 'running' }) => ({
  project: 'p', name: 'r', startedMs: 1,
  tasks: [{ id: 'a', state: 'ok', startedMs: 1, durationMs: 1 }, { id: 'b', startedMs: 1, state: 'x', ...b }, { id: 'secret', state: 'ok' }],
});

describe('TemplateFrameComponent', () => {
  beforeEach(() => {
    // Test files can share one document, and another may have left it light.
    delete document.documentElement.dataset['theme'];
    stubBlobAddress();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function show() {
    TestBed.configureTestingModule({ imports: [TemplateFrameComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    const fixture = TestBed.createComponent(TemplateFrameComponent);
    fixture.componentRef.setInput('run', run());
    fixture.componentRef.setInput('template', template);
    const opened: string[] = [];
    fixture.componentInstance.open.subscribe((id) => opened.push(id));
    await fixture.whenStable();
    const frame: HTMLIFrameElement = fixture.nativeElement.querySelector('iframe');
    const page = frame.contentWindow!;
    const post = vi.spyOn(page, 'postMessage').mockImplementation(() => undefined);
    const say = async (data: unknown, source: Window = page) => {
      window.dispatchEvent(new MessageEvent('message', { data, source }));
      await fixture.whenStable();
    };
    const sent = (kind: string) => post.mock.calls.map(([m]) => m as Record<string, any>).filter((m) => m['kind'] === kind);
    const answer = async (answers: object) => {
      const http = TestBed.inject(HttpTestingController);
      await vi.waitFor(() => http.expectOne((r) => r.url.endsWith('/answers')).flush({ answers }));
      await fixture.whenStable();
    };
    return { fixture, frame, say, sent, answer, opened, text: () => fixture.nativeElement.textContent as string };
  }

  it('seals the frame and loads the page from a blob address', async () => {
    const { frame } = await show();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('src')).toBe('blob:test');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
  });

  it('ignores another window, an agent the page was not given and an unknown message', async () => {
    const { say, sent, opened, fixture } = await show();
    await say({ kind: 'ready' }, window);
    expect(sent('run')).toEqual([]);
    await say({ kind: 'open', id: 'a' }, window);
    await say({ kind: 'open', id: 'secret' });
    await say({ kind: 'navigate', id: 'a' });
    await say(null);
    expect(opened).toEqual([]);
    await say({ kind: 'open', id: 'a' });
    expect(opened).toEqual(['a']);
    fixture.destroy();
  });

  it('sends the font to a page that is ready, and again when it reloads', async () => {
    const { say, sent } = await show();
    expect(sent('font')).toEqual([]);
    await say({ kind: 'ready' });
    await vi.waitFor(() => expect(sent('font')).toHaveLength(1));
    expect(sent('font')[0]['faces']).toEqual([]);
    await say({ kind: 'ready' });
    await vi.waitFor(() => expect(sent('font')).toHaveLength(2));
  });

  it('never hides the frame while it loads, because the browser then starts its page last', async () => {
    const { frame } = await show();
    expect(frame.style.height).toBe('0px');
    expect(getComputedStyle(frame).visibility).toBe('visible');
  });

  it('holds the height to its limits', async () => {
    const { say, frame } = await show();
    const heights: string[] = [];
    for (const height of [5, NaN, 640, '900', 10_000_000]) {
      await say({ kind: 'height', height });
      heights.push(frame.style.height);
    }
    expect(heights).toEqual(['100px', '100px', '640px', '640px', '20000px']);
  });

  it("shows the page's error as text, cut short", async () => {
    const { say, text, fixture } = await show();
    await say({ kind: 'error', text: `<b id="x">boom</b>${'y'.repeat(400)}` });
    expect(text()).toContain('This page hit an error');
    expect(text()).toContain('<b id="x">boom</b>');
    expect(fixture.nativeElement.querySelector('#x')).toBeNull();
    expect(text()).not.toContain('y'.repeat(300));
  });

  it('sends the run again only when something changed, with only the answers that did', async () => {
    const { say, sent, answer, fixture } = await show();
    await say({ kind: 'ready' });
    expect(sent('run').length).toBe(1);
    expect(sent('run')[0]['agents'].map((a: { id: string }) => a.id)).toEqual(['a', 'b']);
    await answer({ a: { ok: true, output: '{"n":1}' } });
    expect(sent('run')[1]['changed']).toEqual([['a', { n: 1 }]]);
    fixture.componentRef.setInput('run', run());
    await fixture.whenStable();
    expect(sent('run').length).toBe(2);
    fixture.componentRef.setInput('run', run({ state: 'ok', durationMs: 4 }));
    await fixture.whenStable();
    expect(sent('run')[2]['changed']).toEqual([]);
    await answer({ b: { ok: true, output: 'text' } });
    expect(sent('run')[3]['changed']).toEqual([['b', 'text']]);
  });

  it('gives a page that loads itself again everything from the start', async () => {
    const { say, sent, answer } = await show();
    await say({ kind: 'ready' });
    await answer({ a: { ok: true, output: 'one' } });
    const before = sent('run').length;
    await say({ kind: 'ready' });
    expect(sent('run').slice(before).map((m) => m['changed'])).toEqual([[['a', 'one']]]);
  });

  it('sends the colours of the mode that is on, and again when it is switched', async () => {
    const { say, sent, fixture } = await show();
    document.documentElement.style.setProperty('--ink', ' #123456');
    await say({ kind: 'ready' });
    document.documentElement.style.removeProperty('--ink');
    expect(sent('look')[0]['variables']['--ink']).toBe('#123456');
    TestBed.inject(ThemeService).toggle();
    await fixture.whenStable();
    expect(sent('look').map((m) => m['scheme'])).toEqual(['dark', 'light']);
    expect(Object.keys(sent('look')[0]['variables'])).toEqual([...PAGE_VARIABLES]);
    TestBed.inject(ThemeService).toggle();
  });
});

describe('the framed page', () => {
  it('starts with the doctype, then the policy, before anything of the template', () => {
    expect(framePage('<p>mine')).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/);
    expect(framePage('<p>mine').indexOf(FRAME_POLICY)).toBeLessThan(framePage('<p>mine').indexOf('<p>mine'));
  });

  it('offers exactly the variables the instruction book lists', () => {
    const book = readFileSync('../skills/swarm/templates.md', 'utf8');
    const table = book.slice(book.indexOf('## Colours and font'), book.indexOf('## Three pieces'));
    expect([...table.matchAll(/`(--[a-z0-9-]+)`/g)].map((m) => m[1]).sort()).toEqual([...PAGE_VARIABLES].sort());
    const tokens = readFileSync('src/styles/_tokens.scss', 'utf8');
    expect(PAGE_VARIABLES.filter((name) => !tokens.includes(`${name}:`))).toEqual([]);
  });
});
