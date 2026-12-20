import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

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
  return chunks.length ? chunks : [{ kind: 'text', text: raw }];
}

function isComplex(v: unknown): boolean {
  return v !== null && typeof v === 'object';
}

@Component({
  selector: 'swarm-json-viewer',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (isArray()) {
      <ol class="ja">
        @for (item of arrayItems(); track $index) {
          <li>
            @if (isNested(item)) {
              <swarm-json-viewer [value]="item" [nested]="true" />
            } @else {
              <span class="jv">{{ formatScalar(item) }}</span>
            }
          </li>
        }
      </ol>
    } @else if (isObject()) {
      <dl class="jo">
        @for (entry of objectEntries(); track entry[0]) {
          <div class="jr" [class.nested]="isNested(entry[1])">
            <dt>{{ entry[0] }}</dt>
            <dd>
              @if (isNested(entry[1])) {
                <swarm-json-viewer [value]="entry[1]" [nested]="true" />
              } @else {
                <span class="jv">{{ formatScalar(entry[1]) }}</span>
              }
            </dd>
          </div>
        }
      </dl>
    } @else if (nested()) {
      <span class="jv">{{ formatScalar(value()) }}</span>
    } @else {
      <pre class="out">{{ formatScalar(value()) }}</pre>
    }
  `,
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
  readonly objectEntries = computed(() => {
    const v = this.value();
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
    return Object.entries(v as Record<string, unknown>);
  });

  isNested(v: unknown): boolean {
    return isComplex(v);
  }

  formatScalar(v: unknown): string {
    if (v === null) return 'null';
    if (v === undefined) return '';
    if (typeof v === 'string') return v;
    return String(v);
  }
}
