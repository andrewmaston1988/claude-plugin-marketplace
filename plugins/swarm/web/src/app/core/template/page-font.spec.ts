import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageFont } from './page-font';

class Face {
  constructor(private readonly values: Record<string, string>) {}
  readonly style = { getPropertyValue: (name: string) => this.values[name] ?? '' };
}
const face = (file: string, family = '"Figtree Variable"') => new Face({ 'font-family': family, src: `url("${file}") format("woff2")` });

describe('pageFont', () => {
  beforeEach(() => {
    vi.stubGlobal('CSSFontFaceRule', Face);
    vi.stubGlobal('fetch', async (url: URL) => ({ ok: !String(url).includes('missing'), status: 404, arrayBuffer: async () => new ArrayBuffer(3) }));
    const closed = { get cssRules() { throw new DOMException('no', 'SecurityError'); } };
    const own = { href: 'http://localhost/a.css', cssRules: [face('one.woff2'), face('missing.woff2'), face('other.woff2', 'Mono')] };
    vi.spyOn(document, 'styleSheets', 'get').mockReturnValue([closed, own] as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends the files it can read past a sheet it may not and a file that is missing', async () => {
    expect((await pageFont('"Figtree Variable", system-ui')).map((f) => [f.family, f.bytes.byteLength])).toEqual([['Figtree Variable', 3]]);
  });
});
