import { humanLabel } from '../names';

/** Lays out whatever an agent returned under its own field names, in its own order. It knows no field by name. */
export interface Fact {
  label: string;
  value: string;
}

export interface Entry {
  /** Short values, side by side. */
  facts: Fact[];
  /** Long values, each under its own label. */
  notes: Fact[];
  groups: Section[];
}

export interface Section {
  label: string;
  count: number;
  lines: string[];
  entries: Entry[];
}

type Fields = Record<string, unknown>;

const LONG = 70;

const isFields = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const isBlank = (v: unknown): boolean =>
  v === null || v === undefined || (typeof v === 'string' && /^(n\/a|none)?$/i.test(v.trim())) ||
  (Array.isArray(v) ? v.length === 0 : typeof v === 'object' && Object.values(v as object).every(isBlank));

const plain = (v: unknown): string => (v === true ? 'Yes' : v === false ? 'No' : String(v));

function readEntry(fields: Fields): Entry {
  const entry: Entry = { facts: [], notes: [], groups: [] };
  for (const [key, value] of Object.entries(fields)) {
    if (isBlank(value)) continue;
    const label = humanLabel(key);
    if (Array.isArray(value)) entry.groups.push(readSection(label, value));
    else if (isFields(value)) entry.groups.push(readSection(label, [value]));
    else (plain(value).length > LONG ? entry.notes : entry.facts).push({ label, value: plain(value) });
  }
  return entry;
}

function readSection(label: string, list: readonly unknown[]): Section {
  const kept = list.flat(Infinity).filter((v) => !isBlank(v));
  return { label, count: kept.length, lines: kept.filter((v) => !isFields(v)).map(plain), entries: kept.filter(isFields).map(readEntry) };
}

/** The whole answer. A top-level list that came back empty keeps its heading, so it reads as "none" and not as missing; inside an item it is left out. */
export function readResult(value: unknown): Entry {
  const fields: Fields = Array.isArray(value) ? { results: value } : isFields(value) ? value : { result: value };
  const lists = Object.entries(fields).filter(([, v]) => Array.isArray(v) || isFields(v));
  return { ...readEntry(fields), groups: lists.map(([key, v]) => readSection(humanLabel(key), Array.isArray(v) ? v : [v])) };
}
