import { TaskRow } from '../api/models';
import { StateFilter, agentState, filterOf, runsAfter } from '../live/agent-state';
import { reduceEdges } from '../live/graph-layout';

export type RowKind = 'agent' | 'branch' | 'more' | 'stretch';

export interface TreeRow {
  key: string;
  kind: RowKind;
  level: 0 | 1;
  name: string;
  /** The agents this row stands for, in order. */
  tasks: TaskRow[];
  /** One entry per line drawn inside a folded row. */
  chains: TaskRow[][];
  open: boolean;
  /** The id to fold or unfold, when the row is a button. */
  fold: string | null;
  top: number;
  height: number;
  /** How far down the row its name, and so its dot, sits. */
  dot: number;
}

export interface RunTree {
  rows: TreeRow[];
  height: number;
  rail: string;
}

export interface TreeOptions {
  /** Only what the operator folded or unfolded by hand. */
  folds: ReadonlyMap<string, boolean>;
  compact: boolean;
  filter: StateFilter;
  find: string;
  picked: string | null;
}

export const RAIL_X = [6, 18] as const;
export const BIG_RUN = 60;
/** Only a main rail longer than this has its calm stretches folded, so opening a branch never folds its neighbours. */
export const LONG_RAIL = 15;
export const STRETCH_MIN = 9;
/** An open track's heading: one line of text. */
const HEADER = 40;
export const FILL = { gap: 6, line: 4 } as const;
/** A stretch of dozens keeps its height: its lines share the space instead of growing the row. */
export const linesHeight = (chains: number): number => Math.min(chains, 24) * FILL.line;
export const stripHeight = (chains: number): number => linesHeight(chains) + FILL.gap;

interface Branch {
  root: TaskRow;
  chains: TaskRow[][];
  /** The root and everything after it is one straight line, so it is a single row. */
  straight: boolean;
  /** The root waited for several agents of this run. */
  join: boolean;
}

const isBad = (t: TaskRow) => filterOf(t) === 'failed';
const isLive = (t: TaskRow) => filterOf(t) === 'working';

/** One drawing asks for the branches of the same list several times, and a new answer from the server is a new list. */
const known = new WeakMap<readonly TaskRow[], Branch[]>();

function branches(tasks: readonly TaskRow[]): Branch[] {
  const found = known.get(tasks) ?? findBranches(tasks);
  known.set(tasks, found);
  return found;
}

function findBranches(tasks: readonly TaskRow[]): Branch[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const parents = reduceEdges(
    new Map(tasks.map((t) => [t.id, runsAfter(t).filter((id) => id !== t.id && byId.has(id))])),
  );
  const kids = new Map<string, TaskRow[]>();
  const roots: TaskRow[] = [];
  for (const t of tasks) {
    const up = parents.get(t.id) ?? [];
    if (up.length !== 1) roots.push(t);
    else kids.set(up[0], [...(kids.get(up[0]) ?? []), t]);
  }

  const seen = new Set<string>();
  const line = (from: TaskRow): TaskRow[] => {
    const out: TaskRow[] = [];
    for (let at: TaskRow | undefined = from; at && !seen.has(at.id); ) {
      seen.add(at.id);
      out.push(at);
      const next: TaskRow[] = kids.get(at.id) ?? [];
      at = next.length === 1 ? next[0] : undefined;
    }
    return out;
  };
  const below = (t: TaskRow): TaskRow[][] =>
    (kids.get(t.id) ?? []).flatMap((k) => {
      const chain = line(k);
      return chain.length ? [chain, ...below(chain[chain.length - 1])] : [];
    });

  const build = (root: TaskRow): Branch => {
    const next = kids.get(root.id) ?? [];
    const join = (parents.get(root.id) ?? []).length > 0;
    // A join keeps a row to itself: what follows it hangs below, so the join stays easy to find.
    if (next.length <= 1 && !join) {
      const chain = line(root);
      const rest = below(chain[chain.length - 1]);
      return rest.length ? { root, chains: [chain.slice(1), ...rest].filter((c) => c.length), straight: false, join } : { root, chains: [chain], straight: true, join };
    }
    seen.add(root.id);
    const chains = below(root);
    return { root, chains: chains.length ? chains : [[root]], straight: !chains.length, join };
  };
  const out = roots.map(build);
  // Agents that only depend on each other in a circle have no root; show them rather than lose them.
  for (const t of tasks) if (!seen.has(t.id)) out.push({ root: t, chains: [line(t)], straight: true, join: false });
  return out;
}

/** "roof" for draw-roof then paint-roof; otherwise the first name and how many follow. */
export function chainName(chain: readonly TaskRow[]): string {
  return sharedName(chain) || `${chain[0].id} +${chain.length - 1}`;
}

/** What the names in a line have in common, or nothing. */
function sharedName(chain: readonly TaskRow[]): string {
  if (chain.length === 1) return chain[0].id;
  const parts = chain.map((t) => t.id.split('-'));
  let same = 0;
  while (parts.every((p) => p.length > same + 1 && p[p.length - 1 - same] === parts[0][parts[0].length - 1 - same])) same++;
  const shared = parts[0].slice(parts[0].length - same).join('-');
  return same && /[a-z]/i.test(shared) ? shared : '';
}

/** The straight line an agent is part of. */
export function lineOf(tasks: readonly TaskRow[], id: string): TaskRow[] {
  return branches(tasks).flatMap(linesOf).find((line) => line.some((t) => t.id === id)) ?? [];
}

const TROUBLE_FIRST = ['failed', 'working', 'blocked', 'waiting', 'done'] as const;

/** The agent that speaks for a row: the one in most trouble, or the last to finish. */
export function spokesman(tasks: readonly TaskRow[]): TaskRow | undefined {
  for (const kind of TROUBLE_FIRST) {
    const of = tasks.filter((t) => filterOf(t) === kind);
    if (of.length) return kind === 'done' ? of[of.length - 1] : of[0];
  }
  return undefined;
}

/** Every line of a track, the agent that opens it included. */
const linesOf = (b: Branch): TaskRow[][] => (b.straight ? b.chains : [[b.root], ...b.chains]);

/** Tracks are numbered from 1 in run order. What follows a join is not a track, so it is named after the join. */
function trackNames(all: readonly Branch[]): Map<Branch, string> {
  const names = new Map<Branch, string>();
  let track = 0;
  for (const b of all) {
    if (!b.straight) names.set(b, b.join ? `${b.root.id} onwards` : `Track ${++track}`);
  }
  return names;
}

/** Inside a track the track says which one it is, so "roof-1" is just "roof", unless two would then match. */
function namesInTrack(b: Branch): Map<string, string> {
  const full = linesOf(b).map((c) => [c[0].id, chainName(c)] as const);
  const short = full.map(([, name]) => name.replace(/-\d+$/, ''));
  const clear = new Set(short).size === short.length;
  return new Map(full.map(([id, name], i) => [id, clear ? short[i] : name]));
}

/** An agent's name and track, as the tree shows them. */
export function placeOf(tasks: readonly TaskRow[], id: string): { name: string; track: string } {
  const all = branches(tasks);
  const b = all.find((x) => members(x).some((t) => t.id === id));
  const line = b && linesOf(b).find((c) => c.some((t) => t.id === id));
  if (!b || !line) return { name: id, track: '' };
  // Agents in a line that share no name each keep their own.
  const own = sharedName(line) ? null : id;
  return b.straight ? { name: own ?? chainName(line), track: '' } : { name: own ?? namesInTrack(b).get(line[0].id) ?? id, track: trackNames(all).get(b) ?? '' };
}

const members = (b: Branch): TaskRow[] => (b.straight ? b.chains[0] : [b.root, ...b.chains.flat()]);

export function buildRunTree(tasks: readonly TaskRow[], o: TreeOptions): RunTree {
  const plain = (text: string) => text.trim().toLowerCase().replace(/[\s_-]+/g, '-');
  const find = plain(o.find);
  const narrowed = o.filter !== 'all' || find !== '';
  const inState = (t: TaskRow) => o.filter === 'all' || filterOf(t) === o.filter;
  const matches = (t: TaskRow) => inState(t) && plain(t.id).includes(find);
  const all = branches(tasks);
  const tracks = trackNames(all);

  const rowH = o.compact ? 42 : 46;
  const rows: TreeRow[] = [];
  let top = 0;
  const push = (r: Omit<TreeRow, 'top' | 'height' | 'dot'>, height = rowH, dot = height / 2) => {
    rows.push({ ...r, top, height, dot });
    top += height;
  };
  /** Named after the whole line, but it stands only for the agents in the chosen state. */
  const agentRow = (line: TaskRow[], level: 0 | 1, name = chainName(line)) => {
    const chain = line.filter(inState);
    const row: Omit<TreeRow, 'top' | 'height' | 'dot'> = { key: line[0].id, kind: 'agent', level, name, tasks: chain, chains: [chain], open: false, fold: null };
    // What an agent is doing takes a line of its own under the name.
    const extra = nowText(chain) !== '';
    if (o.compact) push(row, extra ? 62 : rowH, 16);
    else push(row, rowH, extra ? 13 : rowH / 2);
  };
  const foldedRow = (key: string, kind: 'branch' | 'stretch', name: string, of: TaskRow[], chains: TaskRow[][]) => {
    push({ key, kind, level: 0, name, tasks: of, chains, open: false, fold: key }, Math.max(rowH, 52, stripHeight(chains.length) + (o.compact ? 62 : 14)), 18);
  };

  const trackKey = (b: Branch) => `track:${b.root.id}`;
  const foldedBranch = (b: Branch) =>
    b.straight ? agentRow(b.chains[0], 0) : foldedRow(trackKey(b), 'branch', tracks.get(b) ?? '', members(b), linesOf(b));

  let calm: Branch[] = [];
  const flushCalm = () => {
    // A run that is calm from end to end has nothing to put beside the fold, so it stays a list.
    if (calm.length < STRETCH_MIN || calm.length === all.length) {
      calm.forEach(foldedBranch);
    } else {
      const key = `stretch:${calm[0].root.id}`;
      const of = calm.flatMap(members);
      const name = `${of.length} agents`;
      if (o.folds.get(key) ?? of.some((t) => t.id === o.picked)) {
        push({ key, kind: 'stretch', level: 0, name, tasks: [], chains: [], open: true, fold: key });
        calm.forEach(foldedBranch);
      } else {
        foldedRow(key, 'stretch', name, of, calm.map(members));
      }
    }
    calm = [];
  };
  /** All done or all waiting: nothing here needs a look. */
  const mood = (b: Branch) => {
    const kinds = new Set(members(b).map(filterOf));
    return kinds.size === 1 && (kinds.has('done') || kinds.has('waiting')) ? [...kinds][0] : null;
  };
  const settle = (b: Branch) => {
    const m = all.length > LONG_RAIL && !narrowed ? mood(b) : null;
    if (calm.length && mood(calm[0]) !== m) flushCalm();
    if (m) calm.push(b);
    else foldedBranch(b);
  };

  for (const b of all) {
    const of = members(b);
    if (narrowed && !of.some(matches)) continue;
    if (b.straight) {
      settle(b);
      continue;
    }
    const id = trackKey(b);
    const lines = linesOf(b);
    const byHand = o.folds.get(id);
    const holdsPicked = byHand === undefined && of.some((t) => t.id === o.picked);
    if (!(narrowed || (byHand ?? holdsPicked))) {
      settle(b);
      continue;
    }
    flushCalm();
    push({ key: id, kind: 'branch', level: 0, name: tracks.get(b) ?? '', tasks: of.filter(inState), chains: lines.map((c) => c.filter(inState)), open: true, fold: id }, HEADER);
    const urgent = (c: TaskRow[]) => c.some((t) => isBad(t) || isLive(t) || t.id === o.picked);
    const moreKey = `more:${id}`;
    const shown = narrowed
      ? lines.filter((c) => c.some(matches))
      : tasks.length > BIG_RUN && b.chains.length > 3 && b.chains.some(urgent) && !o.folds.get(moreKey)
        ? lines.filter(urgent)
        : lines;
    const names = namesInTrack(b);
    for (const c of shown) agentRow(c, 1, names.get(c[0].id));
    const hidden = narrowed ? [] : lines.filter((c) => !shown.includes(c));
    if (hidden.length) {
      push({ key: moreKey, kind: 'more', level: 1, name: `Show ${hidden.length} more`, tasks: hidden.flat(), chains: hidden, open: false, fold: moreKey });
    }
  }
  flushCalm();
  return { rows, height: top, rail: railPath(rows) };
}

/** What the row's working agent is doing, or why its failed one failed. */
export function nowText(tasks: readonly TaskRow[]): string {
  const lead = spokesman(tasks);
  if (!lead) return '';
  if (lead.error) return lead.error;
  if (agentState(lead).tone !== 'run') return '';
  // The tool an agent hands its answer in with; the engine may add an argument after the name.
  return /^StructuredOutput\b/.test(lead.activity ?? '') ? 'Writing its answer' : lead.activity || lead.summary || '';
}

export const dotY = (row: TreeRow): number => row.top + row.dot;

function railPath(rows: readonly TreeRow[]): string {
  const main = rows.filter((r) => r.level === 0);
  if (!main.length) return '';
  const [x0, x1] = RAIL_X;
  let d = main.length > 1 ? `M${x0} ${dotY(main[0])}V${dotY(main[main.length - 1])}` : '';
  let from = 0;
  for (const r of rows) {
    if (r.level === 0) from = dotY(r);
    else if (r.kind === 'agent') {
      const y = dotY(r);
      d += `M${x0} ${from}V${y - 9}q0 9 9 9H${x1}`;
    }
  }
  return d;
}
