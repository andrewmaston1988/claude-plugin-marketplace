import { TaskRow } from '../api/models';

/**
 * Transitive reduction: drop edge U -> N when U is already an ancestor of another
 * upstream of N. Cycle-safe via a visiting set.
 */
export function reduceEdges(targetsByKey: ReadonlyMap<string, readonly string[] | ReadonlySet<string>>): Map<string, string[]> {
  const ancestors = new Map<string, Set<string>>();
  const visiting = new Set<string>();

  const getAncestors = (key: string): Set<string> => {
    const cached = ancestors.get(key);
    if (cached) return cached;
    if (visiting.has(key)) return new Set();
    visiting.add(key);
    const out = new Set<string>();
    for (const parent of targetsByKey.get(key) ?? []) {
      out.add(parent);
      for (const grand of getAncestors(parent)) {
        out.add(grand);
      }
    }
    visiting.delete(key);
    ancestors.set(key, out);
    return out;
  };

  const reduced = new Map<string, string[]>();
  for (const [key, parents] of targetsByKey.entries()) {
    const uniq = [...new Set(parents)];
    const kept = uniq.filter((u) =>
      !uniq.some((other) => other !== u && getAncestors(other).has(u)),
    );
    reduced.set(key, kept);
  }
  return reduced;
}

export function stateOfGroup(kids: readonly { state: string }[]): 'run' | 'bad' | 'warn' | 'ok' | 'pend' {
  if (kids.some((k) => k.state === 'running' || k.state === 'retrying')) return 'run';
  if (kids.some((k) => /failed|blocked/.test(k.state))) return 'bad';
  if (kids.some((k) => k.state === 'rate-limited' || k.state === 'quota')) return 'warn';
  if (kids.every((k) => k.state === 'ok' || k.state === 'skipped')) return 'ok';
  return 'pend';
}

export const MAX_RAIL_LANES = 24;

export interface RailPitchSpec {
  laneW: number;
  x0: number;
  r: number;
  width: number;
  x: (lane: number) => number;
}

export function railPitch(maxLane: number): RailPitchSpec {
  const laneW = maxLane > 12 ? 5 : maxLane > 5 ? 8 : 14;
  const x0 = 12;
  const last = Math.min(maxLane, MAX_RAIL_LANES - 1);
  return {
    laneW,
    x0,
    r: maxLane > 12 ? 2.5 : maxLane > 5 ? 3.5 : 5,
    width: Math.max(56, x0 + last * laneW + 19),
    x: (lane: number) => x0 + Math.min(lane, MAX_RAIL_LANES - 1) * laneW,
  };
}

export interface PageRowInput {
  type: 'wave' | 'node' | 'label' | 'task';
  wave?: number;
  open?: boolean;
  id?: string;
  task?: Pick<TaskRow, 'id' | 'after' | 'state'>;
  tasks?: Array<Pick<TaskRow, 'id' | 'after' | 'state'>>;
  kids?: Array<Pick<TaskRow, 'id' | 'after' | 'state'>>;
  block?: string;
}

export interface RailRow {
  key: string;
  index: number;
  kind: 'label' | 'node';
  block?: string;
  root?: boolean;
  sink?: boolean;
  parents: string[];
  states: string[];
}

export function railRows(rows: readonly PageRowInput[]): RailRow[] {
  const keyOf = new Map<string, string>();
  const drawn: Array<{
    key: string;
    index: number;
    own: Array<Pick<TaskRow, 'id' | 'after' | 'state'>>;
    kind: 'label' | 'node';
    block?: string;
    root?: boolean;
    sink?: boolean;
  }> = [];

  rows.forEach((r, index) => {
    let own: Array<Pick<TaskRow, 'id' | 'after' | 'state'>>;
    let key = r.id ?? '';
    if (r.type === 'wave') {
      if (r.open) return;
      key = `wave:${r.wave}`;
      own = r.tasks ?? [];
    } else if (r.type === 'node') {
      own = [r.task!, ...(r.kids ?? [])];
    } else {
      own = [r.task!];
    }
    for (const t of own) keyOf.set(t.id, key);
    drawn.push({
      key,
      index,
      own,
      kind: r.type === 'label' ? 'label' : 'node',
      block: r.type === 'task' ? r.block : undefined,
    });
  });

  const blockOf = new Map(drawn.filter((e) => e.block).map((e) => [e.key, e.block!]));
  const inBlock = (e: (typeof drawn)[number]) =>
    (e.own[0]?.after ?? []).filter((a) => blockOf.get(a) === e.block);
  const dependedOn = new Set(drawn.filter((e) => e.block).flatMap(inBlock));
  const targetsByKey = new Map<string, Set<string>>();

  for (const e of drawn) {
    const parents = new Set<string>();
    if (e.block) {
      const local = inBlock(e);
      e.root = !local.length;
      e.sink = !dependedOn.has(e.key);
      if (e.root) parents.add(e.block);
      for (const a of local) parents.add(a);
    } else {
      for (const t of e.own) {
        for (const a of t.after ?? []) {
          const k = blockOf.get(a) ?? keyOf.get(a);
          if (k && k !== e.key) parents.add(k);
        }
      }
    }
    targetsByKey.set(e.key, parents);
  }

  const reduced = reduceEdges(targetsByKey);
  return drawn.map((e) => ({
    key: e.key,
    index: e.index,
    kind: e.kind,
    block: e.block,
    root: e.root,
    sink: e.sink,
    parents: reduced.get(e.key) ?? [],
    states: e.own.map((t) => t.state),
  }));
}

export interface RailSegment {
  lane0: number;
  row0: number;
  off0: number;
  lane1: number;
  row1: number;
  off1: number;
  carries: string[];
  step?: boolean;
}

export interface RailCurve {
  from: number;
  to: number;
  row: number;
  kind: 'in' | 'out';
  carries: string[];
}

export interface RailLayoutOutput {
  lanes: Map<string, number>;
  segments: RailSegment[];
  curves: RailCurve[];
  nodes: Array<{ key: string; lane: number; row: number }>;
  landed: Array<[string, string]>;
  maxLane: number;
}

interface SlotState {
  from: string;
  targets: Set<string>;
  upstream: Set<string>;
  merged: Set<string>;
  lane: number;
  seg: { lane: number; row: number; off: number };
}

export function railLayout(rows: readonly RailRow[]): RailLayoutOutput {
  const kids = new Map<string, string[]>();
  for (const r of rows) {
    for (const p of r.parents) {
      const list = kids.get(p);
      if (list) list.push(r.key);
      else kids.set(p, [r.key]);
    }
  }
  let slots: Array<SlotState | null> = [];
  const segments: RailSegment[] = [];
  const curves: RailCurve[] = [];
  const nodes: Array<{ key: string; lane: number; row: number }> = [];
  const landed: Array<[string, string]> = [];
  const lanes = new Map<string, number>();
  const trunks = new Map<string, SlotState>();
  let maxLane = 0;

  const carriesOf = (s: SlotState) => [...s.upstream, ...s.merged];
  const open = (s: SlotState, lane: number, row: number, off: number) => {
    s.lane = lane;
    s.seg = { lane, row, off };
  };
  const close = (s: SlotState, row: number, off: number) => {
    segments.push({
      lane0: s.seg.lane,
      row0: s.seg.row,
      off0: s.seg.off,
      lane1: s.lane,
      row1: row,
      off1: off,
      carries: carriesOf(s),
    });
  };
  const freeFrom = (i: number) => {
    let idx = i;
    while (slots[idx]) idx++;
    return idx;
  };

  for (const r of rows) {
    const i = r.index;
    const trunk = r.block ? trunks.get(r.block) ?? null : null;
    let L: number | undefined;

    if (r.root && trunk) {
      L = trunk.lane + 1;
      if (slots[L]) {
        slots = [...slots.slice(0, L), null, ...slots.slice(L)];
        slots.forEach((s, k) => {
          if (!s || s.lane === k) return;
          close(s, i, -40);
          segments.push({
            lane0: s.lane,
            row0: i,
            off0: -40,
            lane1: k,
            row1: i,
            off1: -26,
            carries: carriesOf(s),
            step: true,
          });
          open(s, k, i, -26);
        });
      }
    }

    const incoming: number[] = [];
    slots.forEach((s, k) => {
      if (s && s.targets.has(r.key)) incoming.push(k);
    });

    if (L === undefined) {
      const cont = incoming.find((k) => slots[k]!.targets.size === 1);
      L = cont !== undefined ? cont : freeFrom(trunk ? trunk.lane + 1 : 0);
    }

    const inherited = new Set<string>();
    for (const k of incoming) {
      const s = slots[k]!;
      s.targets.delete(r.key);
      landed.push([s.from, r.key]);
      for (const c of carriesOf(s)) inherited.add(c);
      if (k === L) {
        close(s, i, 0);
        slots[k] = null;
        continue;
      }
      curves.push({
        from: k,
        to: L,
        row: i,
        kind: 'in',
        carries: r.root ? [...s.upstream] : carriesOf(s),
      });
      if (!s.targets.size) {
        close(s, i, -22);
        slots[k] = null;
      }
    }

    lanes.set(r.key, L);
    if (r.kind !== 'label') nodes.push({ key: r.key, lane: L, row: i });

    if (r.sink && trunk && slots[trunk.lane] === trunk) {
      curves.push({ from: L, to: trunk.lane, row: i, kind: 'out', carries: [r.key] });
      close(trunk, i, 22);
      trunk.merged.add(r.key);
      open(trunk, trunk.lane, i, 22);
    }

    const targets = new Set(kids.get(r.key) ?? []);
    if (targets.size) {
      const s: SlotState = {
        from: r.key,
        targets,
        upstream: r.kind === 'label' ? inherited : new Set([r.key]),
        merged: new Set(),
        lane: L,
        seg: { lane: L, row: i, off: 0 },
      };
      slots[L] = s;
      if (r.kind === 'label') trunks.set(r.key, s);
    }

    slots.forEach((s, k) => {
      if (s) maxLane = Math.max(maxLane, k);
    });
    maxLane = Math.max(maxLane, L);
  }

  const last = rows.length ? rows[rows.length - 1].index : 0;
  for (const s of slots) if (s) close(s, last, 0);
  return { lanes, segments, curves, nodes, landed, maxLane };
}

export interface WaveGroup {
  depth: number;
  tasks: TaskRow[];
  live: boolean;
  isDigest: boolean;
}

export function groupTasksByWave(tasks: readonly TaskRow[]): WaveGroup[] {
  const byDepth = new Map<number, TaskRow[]>();
  for (const t of tasks) {
    const d = t.depth ?? 0;
    const list = byDepth.get(d);
    if (list) list.push(t);
    else byDepth.set(d, [t]);
  }
  return [...byDepth.keys()]
    .sort((a, b) => a - b)
    .map((depth) => {
      const list = byDepth.get(depth) ?? [];
      return {
        depth,
        tasks: list,
        live: list.some((t) => t.state === 'running' || t.state === 'retrying'),
        isDigest: list.length > 0 && list.every((t) => t.kind === 'digest' || t.id === 'digest'),
      };
    });
}

export function nodeSubgraph(tasks: readonly TaskRow[], nodeId: string): TaskRow[] {
  return tasks.filter(
    (t) =>
      t.id === nodeId ||
      t.parent === nodeId ||
      t.id.startsWith(`${nodeId}/`) ||
      t.id.startsWith(`${nodeId}:`),
  );
}

export interface RailNode {
  key: string;
  x: number;
  y: number;
  state: string;
  running: boolean;
}

export interface RailEdge {
  key: string;
  d: string;
  tone: string;
  dashed: boolean;
}

export interface RailLayoutResult {
  width: number;
  height: number;
  dotRadius: number;
  nodes: RailNode[];
  edges: RailEdge[];
}

export function computeRailLayout(
  waves: readonly WaveGroup[],
  closedWaves: ReadonlySet<number>,
  opts: {
    rowHeight?: number;
    waveHeaderHeight?: number;
    width?: number;
    measuredY?: ReadonlyMap<string, number>;
    measuredHeight?: number;
  } = {},
): RailLayoutResult {
  const rowH = opts.rowHeight ?? 56;
  const waveH = opts.waveHeaderHeight ?? 32;

  const pageRows: PageRowInput[] = [];
  const yByIndex = new Map<number, number>();
  const stateByKey = new Map<string, string>();
  const forEachByKey = new Map<string, boolean>();
  let y = 0;

  for (const w of waves) {
    const isClosed = closedWaves.has(w.depth);
    const waveIdx = pageRows.length;
    pageRows.push({ type: 'wave', wave: w.depth, open: !isClosed, tasks: w.tasks });
    y += waveH;
    if (isClosed) {
      const wk = `wave:${w.depth}`;
      yByIndex.set(waveIdx, opts.measuredY?.get(wk) ?? y + rowH / 2);
      y += rowH;
      const st = stateOfGroup(w.tasks);
      stateByKey.set(wk, st === 'run' ? 'running' : st === 'bad' ? 'failed' : st === 'warn' ? 'rate-limited' : st === 'ok' ? 'ok' : 'pending');
    } else {
      for (const t of w.tasks) {
        const idx = pageRows.length;
        pageRows.push({ type: 'task', wave: w.depth, id: t.id, task: t });
        yByIndex.set(idx, opts.measuredY?.get(t.id) ?? y + rowH / 2);
        y += rowH;
        stateByKey.set(t.id, t.state);
        forEachByKey.set(t.id, !!t.forEach);
      }
    }
  }

  const rows = railRows(pageRows);
  const layout = railLayout(rows);
  const pitch = railPitch(layout.maxLane);
  const rowMap = new Map(rows.map((r) => [r.key, r]));
  const colorOf = (carries: readonly string[]): string =>
    stateOfGroup(carries.flatMap((k) => (rowMap.get(k)?.states ?? ['pending']).map((state) => ({ state }))));

  const nodes: RailNode[] = layout.nodes.map((n) => {
    const st = stateByKey.get(n.key) ?? 'pending';
    return {
      key: n.key,
      x: pitch.x(n.lane),
      y: yByIndex.get(n.row) ?? 0,
      state: st,
      running: st === 'running' || st === 'retrying',
    };
  });

  const edges: RailEdge[] = [];
  layout.segments.forEach((s, idx) => {
    const x0 = pitch.x(s.lane0);
    const y0 = (yByIndex.get(s.row0) ?? 0) + s.off0;
    const x1 = pitch.x(s.lane1);
    const y1 = (yByIndex.get(s.row1) ?? 0) + s.off1;
    const d = Math.abs(x0 - x1) < 0.5 ? `M${x0} ${y0}V${y1}` : `M${x0} ${y0}C${x0} ${(y0 + y1) / 2} ${x1} ${(y0 + y1) / 2} ${x1} ${y1}`;
    edges.push({ key: `seg-${idx}`, d, tone: colorOf(s.carries), dashed: false });
  });

  layout.curves.forEach((c, idx) => {
    const x0 = pitch.x(c.from);
    const x1 = pitch.x(c.to);
    const cy = yByIndex.get(c.row) ?? 0;
    const y0 = c.kind === 'in' ? cy - 22 : cy;
    const y1 = c.kind === 'in' ? cy : cy + 22;
    const midY = (y0 + y1) / 2;
    const d = `M${x0} ${y0}C${x0} ${midY} ${x1} ${midY} ${x1} ${y1}`;
    edges.push({ key: `cur-${idx}`, d, tone: colorOf(c.carries), dashed: !!forEachByKey.get(c.carries[0]) });
  });

  return {
    width: opts.width ?? pitch.width,
    height: Math.max(opts.measuredHeight ?? y, 1),
    dotRadius: pitch.r,
    nodes,
    edges,
  };
}
