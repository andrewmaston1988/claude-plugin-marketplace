export interface FontFile {
  family: string;
  weight: string;
  style: string;
  unicodeRange: string;
  bytes: ArrayBuffer;
}

/** The files behind the first family of a `font-family` list. A sealed frame cannot fetch them, so they are sent to it. Uses nothing outside itself: the browser tests run it alone. */
export async function pageFont(stack: string): Promise<FontFile[]> {
  // A browser extension's sheet may refuse to be read.
  const rulesOf = (sheet: CSSStyleSheet) => {
    try {
      return [...sheet.cssRules];
    } catch {
      return [];
    }
  };
  const family = stack.split(',')[0].replace(/["']/g, '').trim();
  const files: Promise<FontFile>[] = [];
  for (const sheet of document.styleSheets) {
    for (const rule of rulesOf(sheet)) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      const value = (name: string) => rule.style.getPropertyValue(name).trim();
      const address = /url\(["']?([^"')]+)/.exec(value('src'))?.[1];
      if (value('font-family').replace(/["']/g, '') !== family || !address) continue;
      files.push(
        fetch(new URL(address, sheet.href ?? document.baseURI)).then(async (answer) => {
          if (!answer.ok) throw new Error(`font file: ${answer.status}`);
          return {
            family,
            weight: value('font-weight') || 'normal',
            style: value('font-style') || 'normal',
            unicodeRange: value('unicode-range') || 'U+0-10FFFF',
            bytes: await answer.arrayBuffer(),
          };
        }),
      );
    }
  }
  return (await Promise.allSettled(files)).flatMap((f) => (f.status === 'fulfilled' ? [f.value] : []));
}
