import { humanLabel } from '../names';

/** Turns whatever an agent returned into sections, entries and labelled facts, so no field name or bracket is shown raw. */
export type BadgeTone = 'bad' | 'warn' | 'ok' | 'plain';

export interface Badge {
  text: string;
  tone: BadgeTone;
}

export interface Fact {
  label: string;
  value: string;
}

export interface Entry {
  title: string;
  badges: Badge[];
  /** "src/a.rs:12", when the entry points at code. */
  where: string;
  quote: string;
  /** Short values, side by side. */
  facts: Fact[];
  /** Long values, each under its own label. */
  notes: Fact[];
  groups: Section[];
}

export interface Section {
  label: string;
  count: number;
  /** "1 blocker, 2 advisory" */
  tally: string;
  /** Replies one agent owes another, such as "not mine": a check on the review, not a result of it. */
  replies: boolean;
  lines: string[];
  entries: Entry[];
}

export interface ResultView extends Omit<Entry, 'title' | 'groups'> {
  sections: Section[];
}

type Fields = Record<string, unknown>;

/** What an entry is about, best first. */
const TITLES = ['finding', 'claim', 'title', 'item', 'summary', 'identifier', 'name', 'question', 'check', 'failure_scenario', 'reason', 'id'];
const BADGES = ['label', 'verdict', 'severity', 'status', 'raised'];
/** The part of an answer worth reading first. */
const FIRST = ['concerns', 'findings', 'verdicts', 'items'];
const LONG = 70;

const TONES: [BadgeTone, RegExp][] = [
  ['bad', /^(blocker|abort|critical|high|fail(ed)?|refuted|no|false)$/i],
  ['warn', /^(advisory|drift|medium|partial|warning)$/i],
  ['ok', /^(pass(ed)?|ok|confirmed|verified|cleared|yes|true)$/i],
];

const isFields = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const isBlank = (v: unknown): boolean =>
  v === null || v === undefined || (typeof v === 'string' && /^(n\/a|none)?$/i.test(v.trim())) ||
  (Array.isArray(v) ? v.length === 0 : typeof v === 'object' && Object.values(v as object).every(isBlank));

const plain = (v: unknown): string => (v === true ? 'Yes' : v === false ? 'No' : String(v));

function badge(text: string): Badge {
  const tone = TONES.find(([, test]) => test.test(text.trim()))?.[0] ?? 'plain';
  return { text: humanLabel(text), tone };
}

function place(f: Fields): { where: string; used: string[] } {
  const file = ['file', 'path'].find((k) => typeof f[k] === 'string' && f[k] !== '');
  if (!file) return { where: '', used: [] };
  const line = typeof f['line'] === 'number' || typeof f['line'] === 'string' ? `:${f['line']}` : '';
  return { where: `${f[file]}${line}`, used: [file, 'line'] };
}

function readEntry(f: Fields): Entry {
  const title = TITLES.find((k) => typeof f[k] === 'string' && !isBlank(f[k]));
  const { where, used } = place(f);
  const badges = BADGES.filter((k) => typeof f[k] === 'string' && !isBlank(f[k]) && String(f[k]).length < 24);
  const quote = typeof f['quote'] === 'string' ? f['quote'].trim() : '';
  const done = new Set([title, ...used, ...badges, 'quote']);
  // "verified" is what a citation should be, so only the others are worth a word.
  if (f['citation'] === 'verified') done.add('citation');

  const entry: Entry = { title: title ? String(f[title]) : '', badges: badges.map((k) => badge(String(f[k]))), where, quote, facts: [], notes: [], groups: [] };
  for (const [key, value] of Object.entries(f)) {
    if (done.has(key) || isBlank(value)) continue;
    const label = humanLabel(key);
    if (Array.isArray(value)) entry.groups.push(readSection(label, value));
    else if (isFields(value)) entry.groups.push(readSection(label, [value]));
    else (plain(value).length > LONG ? entry.notes : entry.facts).push({ label, value: plain(value) });
  }
  if (!entry.title && entry.where) entry.title = entry.where;
  if (!entry.title && entry.notes.length) entry.title = entry.notes.shift()?.value ?? '';
  if (!entry.title) entry.title = entry.facts.splice(0).map((x) => `${x.label} ${x.value}`).join(', ');
  return entry;
}

function readSection(label: string, list: readonly unknown[]): Section {
  const kept = list.flat(Infinity).filter((v) => !isBlank(v));
  const entries = kept.filter(isFields).map(readEntry).map((e, i) => (e.title ? e : { ...e, title: `${label} ${i + 1}` }));
  const counts = new Map<string, number>();
  for (const e of entries) if (e.badges[0]) counts.set(e.badges[0].text.toLowerCase(), (counts.get(e.badges[0].text.toLowerCase()) ?? 0) + 1);
  return {
    label,
    replies: kept.length > 0 && kept.every((v) => isFields(v) && 'raised' in v && 'verdict' in v),
    count: kept.length,
    tally: [...counts].map(([word, n]) => `${n} ${word}`).join(', '),
    lines: kept.filter((v) => !isFields(v)).map(plain),
    entries,
  };
}

export function readResult(value: unknown): ResultView {
  const fields: Fields = Array.isArray(value) ? { results: value } : isFields(value) ? value : { result: value };
  const lists = Object.entries(fields).filter(([, v]) => Array.isArray(v) || isFields(v));
  const rest = Object.fromEntries(Object.entries(fields).filter(([, v]) => !Array.isArray(v) && !isFields(v)));
  const titled = TITLES.find((k) => typeof rest[k] === 'string' && !isBlank(rest[k]));
  const { title, badges, where, quote, facts, notes } = readEntry(titled ? rest : { ...rest, title: 'x' });
  const rank = (key: string) => (FIRST.includes(key) ? FIRST.indexOf(key) : FIRST.length);
  return {
    badges, where, quote, facts,
    notes: titled && title ? [{ label: humanLabel(titled), value: title }, ...notes] : notes,
    sections: lists.sort(([a], [b]) => rank(a) - rank(b)).map(([key, v]) => readSection(humanLabel(key), Array.isArray(v) ? v : [v])),
  };
}

/** Where a long sentence turns from what is wrong to what follows from it. */
const TURN = /[.;:]\s+| [—–] |, (?=(?:so|which|because|but|while|meaning|leaving|causing)\b)/g;

/** A headline that ends on a whole thought, and the rest. Never cuts a sentence short. */
export function splitLead(text: string): { lead: string; rest: string } {
  if (text.length > 90) {
    for (const turn of text.matchAll(TURN)) {
      if (turn.index < 30) continue;
      if (turn.index > 180) break;
      const rest = text.slice(turn.index + turn[0].length);
      return { lead: text.slice(0, turn.index), rest: rest.charAt(0).toUpperCase() + rest.slice(1) };
    }
  }
  return { lead: text, rest: '' };
}
