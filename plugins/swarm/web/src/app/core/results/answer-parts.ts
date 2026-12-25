import { LeafDetail } from '../api/models';
import { JsonChunk, splitJson } from './split-json';

type Stored = Pick<LeafDetail, 'output' | 'outputJson' | 'text'>;

/** The one rule for which stored field holds an agent's answer. */
export function resultParts(leaf: Stored | null): JsonChunk[] {
  if (!leaf) return [];
  if (leaf.outputJson && typeof leaf.outputJson === 'object') {
    // The block alone would lose what the agent wrote around it.
    const block = JSON.stringify(leaf.outputJson);
    const written = typeof leaf.output === 'string' ? splitJson(leaf.output) : [];
    return written.some((p) => p.kind === 'json' && JSON.stringify(p.value) === block) ? written : [{ kind: 'json', value: leaf.outputJson }];
  }
  if (leaf.output && typeof leaf.output === 'object') return [{ kind: 'json', value: leaf.output }];
  const text = leaf.output != null ? String(leaf.output) : (leaf.text ?? '');
  return text ? splitJson(text) : [];
}

/** "[1]" in a sentence is a reference, not an answer. */
const isReference = (value: unknown) => Array.isArray(value) && value.every((v) => typeof v === 'number');

/** `splitJson` stops at the first bare block, so the words around it are searched too. */
function blocksIn(parts: JsonChunk[]): unknown[] {
  if (parts.length === 1) return parts[0].kind === 'json' ? [parts[0].value] : [];
  return parts.flatMap((part) => {
    if (part.kind === 'json') return isReference(part.value) ? [] : [part.value];
    return blocksIn(splitJson(part.text ?? ''));
  });
}

/** An object or list when the answer holds exactly one; otherwise the text, so nothing is dropped. */
export function answerOf(leaf: Stored): unknown {
  const blocks = blocksIn(resultParts(leaf));
  return blocks.length === 1 ? blocks[0] : (leaf.output ?? leaf.text ?? null);
}
