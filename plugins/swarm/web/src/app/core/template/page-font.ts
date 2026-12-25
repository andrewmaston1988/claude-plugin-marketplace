export interface FontFile {
  family: string;
  weight: string;
  style: string;
  unicodeRange: string;
  bytes: ArrayBuffer;
}

/** The files behind one of the page's own `@font-face` families. A sealed frame cannot fetch them, so they are sent to it. */
export async function pageFont(family: string): Promise<FontFile[]> {
  const files: Promise<FontFile>[] = [];
  for (const sheet of document.styleSheets) {
    for (const rule of sheet.cssRules) {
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
  return Promise.all(files);
}
