import { ChangeDetectionStrategy, Component, computed, input, linkedSignal } from '@angular/core';

export interface JsonChunk {
  kind: 'text' | 'json';
  text?: string;
  value?: unknown;
}

export function splitJson(raw: string): JsonChunk[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return [{ kind: 'json', value: JSON.parse(trimmed) }];
    } catch {
      // fall through to fenced-block scan
    }
  }
  const chunks: JsonChunk[] = [];
  const re = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const before = raw.slice(last, m.index).trim();
    if (before) chunks.push({ kind: 'text', text: before });
    const body = m[1].trim();
    try {
      chunks.push({ kind: 'json', value: JSON.parse(body) });
    } catch {
      chunks.push({ kind: 'text', text: m[0] });
    }
    last = m.index + m[0].length;
  }
  const tail = raw.slice(last).trim();
  if (tail) chunks.push({ kind: 'text', text: tail });
  if (chunks.some((c) => c.kind === 'json')) return chunks;

  // Leaves often wrap their JSON in a sentence or two ("Spot-checks confirmed… {…}"):
  // find the first { or [ and the last matching closer, rendering prose around it as text.
  const objIdx = raw.indexOf('{');
  const arrIdx = raw.indexOf('[');
  const start = Math.min(objIdx < 0 ? Infinity : objIdx, arrIdx < 0 ? Infinity : arrIdx);
  if (Number.isFinite(start)) {
    const closer = raw[start] === '{' ? '}' : ']';
    for (let end = raw.lastIndexOf(closer); end > start; end = raw.lastIndexOf(closer, end - 1)) {
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1));
        const out: JsonChunk[] = [];
        const before = raw.slice(0, start).trim();
        const after = raw.slice(end + 1).trim();
        if (before) out.push({ kind: 'text', text: before });
        out.push({ kind: 'json', value: parsed });
        if (after) out.push({ kind: 'text', text: after });
        return out;
      } catch {
        // try earlier matching closer
      }
    }
  }
  return chunks.length ? chunks : [{ kind: 'text', text: raw }];
}

/** How many items of a list show before "Show N more": folded objects take one or two lines each. */
const FIRST_OBJECTS = 8;
const FIRST_LINES = 6;

/** The field that says what an object is about, best first. */
const HEADLINES = ['finding', 'title', 'summary', 'claim', 'concern', 'failure_scenario', 'question', 'name', 'id'];

function headline(item: object): string {
  const fields = item as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
  const named = HEADLINES.find((name) => text(fields[name]));
  return String(named ? fields[named] : (Object.values(fields).find(text) ?? Object.keys(fields).join(', ')));
}

function isComplex(v: unknown): boolean {
  if (v === null || typeof v !== 'object') return false;
  return Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0;
}

@Component({
  selector: 'swarm-json-viewer',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './json-viewer.component.html',
  styleUrl: './json-viewer.component.scss',
})
export class JsonViewerComponent {
  readonly value = input<unknown>(null);
  readonly nested = input<boolean>(false);

  readonly isArray = computed(() => Array.isArray(this.value()));
  readonly isObject = computed(() => {
    const v = this.value();
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  });

  readonly arrayItems = computed(() => (Array.isArray(this.value()) ? (this.value() as unknown[]) : []));
  readonly allItems = linkedSignal({ source: this.value, computation: () => false });
  readonly shownItems = computed(() => {
    const items = this.arrayItems();
    const first = items.some(isComplex) ? FIRST_OBJECTS : FIRST_LINES;
    return this.allItems() || items.length <= first + 1 ? items : items.slice(0, first);
  });
  readonly objectEntries = computed(() => {
    const v = this.value();
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
    return Object.entries(v as Record<string, unknown>);
  });

  /** Null for anything short enough to print as it is. */
  headlineOf(v: unknown): string | null {
    return isComplex(v) && !Array.isArray(v) && this.arrayItems().length > 1 ? headline(v as object) : null;
  }

  isNested(v: unknown): boolean {
    return isComplex(v);
  }

  nestedBadge(v: unknown): string {
    if (!isComplex(v)) return '';
    return Array.isArray(v) ? `[${v.length}]` : '{…}';
  }

  formatScalar(v: unknown): string {
    if (v === null) return 'null';
    if (v === undefined) return '';
    if (typeof v === 'string') return v;
    return String(v);
  }
}
