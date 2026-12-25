/** The small part of Markdown agents write: headings, lists, tables, code blocks, bold and `code`. */
export interface Span {
  kind: 'text' | 'code' | 'bold';
  text: string;
}

export type ProseBlock =
  | { kind: 'heading' | 'para'; spans: Span[] }
  | { kind: 'code'; text: string }
  | { kind: 'list'; ordered: boolean; items: { depth: number; spans: Span[] }[] }
  | { kind: 'table'; head: Span[][]; rows: Span[][][] };

/** Code names written without backticks: `retry_offered`, `LineKey::RetryOffer`. */
const CODE_NAME = /(\b[A-Za-z0-9]+(?:(?:_|::)[A-Za-z0-9]+)+(?:\(\))?)/;
const markNames = (text: string): Span[] =>
  text.split(CODE_NAME).flatMap((part, i): Span[] => (part === '' ? [] : [{ kind: i % 2 ? 'code' : 'text', text: part }]));

export function readSpans(text: string): Span[] {
  return text
    .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)
    .filter((part) => part !== '')
    .map((part): Span => {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return { kind: 'code', text: part.slice(1, -1) };
      if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) return { kind: 'bold', text: part.slice(2, -2) };
      return { kind: 'text', text: part };
    })
    .flatMap((s) => (s.kind === 'text' ? markNames(s.text) : [s]));
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const RULE = /^\s*\|?[\s:|-]*-{3}[\s:|-]*$/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => readSpans(c.trim()));

export function readProse(raw: string): ProseBlock[] {
  const lines = raw.replace(/\r/g, '').split('\n');
  const out: ProseBlock[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: 'para', spans: readSpans(para.join('\n')) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = LIST.exec(line);
    if (/^\s*```/.test(line)) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) body.push(lines[i]);
      out.push({ kind: 'code', text: body.join('\n') });
    } else if (heading) {
      flush();
      out.push({ kind: 'heading', spans: readSpans(heading[1]) });
    } else if (line.includes('|') && RULE.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      flush();
      const head = cells(line);
      const rows: Span[][][] = [];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      i--;
      out.push({ kind: 'table', head, rows });
    } else if (item) {
      flush();
      const entry = { depth: Math.min(3, Math.floor(item[1].length / 2)), spans: readSpans(item[3]) };
      const last = out[out.length - 1];
      if (last?.kind === 'list') last.items.push(entry);
      else out.push({ kind: 'list', ordered: /\d/.test(item[2]), items: [entry] });
    } else if (line.trim() === '' || /^\s*-{3,}\s*$/.test(line)) {
      flush();
    } else {
      const last = out[out.length - 1];
      if (!para.length && /^\s{2,}\S/.test(line) && last?.kind === 'list') last.items[last.items.length - 1].spans.push(...readSpans(` ${line.trim()}`));
      else para.push(line);
    }
  }
  flush();
  return out;
}
