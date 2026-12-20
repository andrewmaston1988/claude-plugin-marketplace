import { describe, expect, it } from 'vitest';
import {
  PageRowInput,
  RailRow,
  computeRailLayout,
  groupTasksByWave,
  nodeSubgraph,
  railLayout,
  railPitch,
  railRows,
  reduceEdges,
  stateOfGroup,
} from './graph-layout';

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const node = (key: string, parents: string[] = [], states: string[] = ['ok'], extra: Partial<RailRow> = {}): Omit<RailRow, 'index'> => ({
  key,
  parents,
  states,
  kind: 'node',
  ...extra,
});
const label = (key: string, parents: string[], states: string[] = ['running']): Omit<RailRow, 'index'> => ({
  key,
  parents,
  states,
  kind: 'label',
});
const indexed = (rows: Array<Omit<RailRow, 'index'>>): RailRow[] => rows.map((r, index) => ({ index, ...r }));

function cloneRows(
  X: string,
  c: number,
  steps: Array<[string, string[]]>,
  states: Record<string, string> = {},
): Array<Omit<RailRow, 'index'>> {
  const locals = new Set(steps.map(([l]) => l));
  const depended = new Set(steps.flatMap(([, ps]) => ps));
  return steps.map(([local, ps]) => {
    const key = `${X}[${c}]~${local}`;
    const root = !ps.some((p) => locals.has(p));
    return node(
      key,
      root ? [X] : ps.map((p) => `${X}[${c}]~${p}`),
      [states[key] || 'pending'],
      { block: X, root, sink: !depended.has(local) },
    );
  });
}

const CHAIN: Array<[string, string[]]> = [['walk', []], ['extend', ['walk']], ['verify', ['extend']]];
const FAN_OUT = indexed([node('scout'), ...range(6).map((i) => node(`lens-${i}`, ['scout']))]);
const FAN_IN = indexed([...range(6).map((i) => node(`find-${i}`)), node('verdict', range(6).map((i) => `find-${i}`))]);
const DIAMOND = indexed([node('plan'), ...range(4).map((i) => node(`w${i}`, ['plan'])), node('join', range(4).map((i) => `w${i}`))]);
const CROSSED = indexed([
  node('plan'), node('a', ['plan']), node('b', ['plan']), node('c', ['plan']),
  node('x', ['a', 'b']), node('y', ['b', 'c']), node('z', ['a', 'c']), node('final', ['x', 'y', 'z']),
]);
const WIDE_20 = indexed([...range(20).map((i) => node(`s${i}`)), node('verdict', range(20).map((i) => `s${i}`))]);
const SIDE_BRANCH = indexed([node('spec'), node('impl', ['spec']), node('docs', ['spec']), node('review', ['impl']), node('land', ['review', 'docs'])]);
const GLOSSARY_STATES: Record<string, string> = {
  'chain-ln[0]~walk': 'ok',
  'chain-ln[0]~extend': 'ok',
  'chain-ln[0]~verify': 'running',
  'chain-pr[0]~walk': 'rate-limited',
};
const GLOSSARY = indexed([
  node('enum-ln'), node('enum-pr'), node('enum-gp'),
  label('chain-ln', ['enum-ln']),
  ...range(3).flatMap((c) => cloneRows('chain-ln', c, CHAIN, GLOSSARY_STATES)),
  label('chain-pr', ['enum-pr']),
  ...range(2).flatMap((c) => cloneRows('chain-pr', c, CHAIN, GLOSSARY_STATES)),
  label('chain-gp', ['enum-gp']),
  ...range(2).flatMap((c) => cloneRows('chain-gp', c, CHAIN, GLOSSARY_STATES)),
  node('glossary', ['chain-ln', 'chain-pr', 'chain-gp'], ['pending']),
]);
const INTERNAL_FANOUT = indexed([
  node('up'), label('X', ['up']),
  ...cloneRows('X', 0, [['walk', []], ['a', ['walk']], ['b', ['walk']], ['verify', ['a', 'b']]]),
  node('down', ['X'], ['pending']),
]);
const PLAIN_FOREACH = indexed([
  node('up'), label('fix', ['up']),
  ...range(4).map((c) => node(`fix[${c}]`, ['fix'], ['ok'], { block: 'fix', root: true, sink: true })),
  node('join', ['fix'], ['pending']),
]);
const UNEXPANDED = indexed([
  node('up'), label('X', ['up']),
  ...cloneRows('X', 0, [['walk', []], ['verify', ['walk']]]),
  node('X[1]', ['X'], ['pending'], { block: 'X', root: true, sink: true }),
  ...cloneRows('X', 2, [['walk', []], ['verify', ['walk']]]),
  node('down', ['X'], ['pending']),
]);
const SHAPES: Record<string, RailRow[]> = {
  FAN_OUT, FAN_IN, DIAMOND, CROSSED, WIDE_20, SIDE_BRANCH, GLOSSARY, INTERNAL_FANOUT, PLAIN_FOREACH, UNEXPANDED,
};

const mkTask = (id: string, after: string[] = [], state = 'ok') => ({ id, after, state });

function thirtyCloneDigest(): PageRowInput[] {
  const up = mkTask('up');
  const X = mkTask('X', ['up'], 'running');
  const members = range(30).flatMap((c) => [mkTask(`X[${c}]~walk`, ['up']), mkTask(`X[${c}]~verify`, [`X[${c}]~walk`])]);
  const digest = mkTask('__digest', ['up', 'X', ...members.map((m) => m.id)], 'pending');
  return [
    { type: 'wave', wave: 0, open: true, tasks: [up] },
    { type: 'task', wave: 0, id: 'up', task: up },
    { type: 'wave', wave: 1, open: true, tasks: [X, ...members] },
    { type: 'label', wave: 1, id: 'X', task: X, kids: members },
    ...members.map((m) => ({ type: 'task' as const, wave: 1, id: m.id, task: m, block: 'X' })),
    { type: 'wave', wave: 2, open: true, tasks: [digest] },
    { type: 'task', wave: 2, id: '__digest', task: digest },
  ];
}

function chainDigest(n: number): PageRowInput[] {
  const steps = range(n).map((i) => mkTask(`s${i}`, i ? [`s${i - 1}`] : []));
  const digest = mkTask('__digest', steps.map((s) => s.id), 'pending');
  return [...steps, digest].flatMap((t, w) => [
    { type: 'wave' as const, wave: w, open: true, tasks: [t] },
    { type: 'task' as const, wave: w, id: t.id, task: t },
  ]);
}

function collapsedWave(): PageRowInput[] {
  const a = mkTask('a'), b = mkTask('b', ['a']), c = mkTask('c', ['a']), d = mkTask('d', ['b'], 'pending');
  return [
    { type: 'wave', wave: 0, open: true, tasks: [a] },
    { type: 'task', wave: 0, id: 'a', task: a },
    { type: 'wave', wave: 1, open: false, tasks: [b, c] },
    { type: 'wave', wave: 2, open: true, tasks: [d] },
    { type: 'task', wave: 2, id: 'd', task: d },
  ];
}

function colourOf(rows: readonly RailRow[], carries: readonly string[]): string {
  const states = new Map(rows.map((r) => [r.key, r.states]));
  return stateOfGroup(carries.flatMap((k) => (states.get(k) ?? []).map((state) => ({ state }))));
}

describe('graph-layout (live-rail parity)', () => {
  it('transitively reduces redundant upstream edges', () => {
    const map = new Map<string, string[]>([['a', []], ['b', ['a']], ['c', ['a', 'b']]]);
    expect(reduceEdges(map).get('c')).toEqual(['b']);
  });

  it('T7: every edge is delivered and no line runs through an unrelated node across all shapes', () => {
    for (const [name, rows] of Object.entries(SHAPES)) {
      const { segments, nodes, landed } = railLayout(rows);
      const want = rows.flatMap((r) => r.parents.map((p) => `${p}>${r.key}`)).sort();
      expect(landed.map(([a, b]) => `${a}>${b}`).sort(), name).toEqual(want);
      for (const s of segments) {
        if (s.lane0 !== s.lane1) continue;
        const through = nodes.filter((n) => n.lane === s.lane0 && n.row > s.row0 && n.row < s.row1);
        expect(through, `${name}: lane ${s.lane0} rows ${s.row0}..${s.row1}`).toEqual([]);
      }
    }
  });

  it('T8: fan-out of six costs one extra lane; clone chain keeps one lane root to sink', () => {
    expect(railLayout(FAN_OUT).maxLane).toBe(1);
    const { lanes } = railLayout(GLOSSARY);
    for (const c of [0, 1, 2]) {
      const ls = ['walk', 'extend', 'verify'].map((l) => lanes.get(`chain-ln[${c}]~${l}`));
      expect(new Set(ls).size).toBe(1);
    }
  });

  it('T9: passing line steps aside only at the clone root that needs its lane', () => {
    const { segments } = railLayout(GLOSSARY);
    const steps = segments.filter((s) => s.step);
    const rootRows = new Set(GLOSSARY.filter((r) => r.root).map((r) => r.index));
    expect(steps.length).toBeGreaterThan(0);
    for (const s of steps) expect(rootRows.has(s.row0)).toBe(true);
    const firstRoot = GLOSSARY.find((r) => r.root)!.index;
    expect(Math.min(...steps.map((s) => s.row0))).toBe(firstRoot);
  });

  it('T10: each clone sink merges back into its trunk and the trunk then carries it', () => {
    const { curves, segments, lanes } = railLayout(GLOSSARY);
    const trunk = lanes.get('chain-ln')!;
    for (const c of [0, 1, 2]) {
      const sink = GLOSSARY.find((r) => r.key === `chain-ln[${c}]~verify`)!;
      const out = curves.find((k) => k.kind === 'out' && k.row === sink.index);
      expect(out?.to).toBe(trunk);
      const after = segments.find((s) => s.lane0 === trunk && s.row0 === sink.index && s.off0 === 22);
      expect(after?.carries.includes(sink.key)).toBe(true);
    }
  });

  it('T11: trunk colour is the rollup of what it carries', () => {
    const { segments, lanes } = railLayout(GLOSSARY);
    const trunk = lanes.get('chain-ln')!;
    const lbl = GLOSSARY.find((r) => r.key === 'chain-ln')!.index;
    const firstMerge = GLOSSARY.find((r) => r.key === 'chain-ln[0]~verify')!.index;
    const above = segments.find((s) => s.lane0 === trunk && s.row0 === lbl)!;
    expect(colourOf(GLOSSARY, above.carries)).toBe('ok');
    const below = segments.find((s) => s.lane0 === trunk && s.row0 === firstMerge)!;
    expect(colourOf(GLOSSARY, below.carries)).toBe('run');
    expect(colourOf(GLOSSARY, ['enum-ln', 'chain-pr[0]~walk'])).toBe('warn');
  });

  it('T12: forEach whose only dependents are its clones still reaches the digest', () => {
    const rows = railRows(thirtyCloneDigest());
    const { segments } = railLayout(rows);
    const digest = rows.find((r) => r.key === '__digest')!;
    expect(digest.parents).toEqual(['X']);
    expect(segments.some((s) => s.row1 === digest.index && s.off1 === 0 && s.carries.includes('X[29]~verify'))).toBe(true);
  });

  it('T13: railPitch is 14/8/5 px by width and clamps lanes at 24', () => {
    expect(railPitch(5).laneW).toBe(14);
    expect(railPitch(6).laneW).toBe(8);
    expect(railPitch(12).laneW).toBe(8);
    expect(railPitch(13).laneW).toBe(5);
    const p = railPitch(40);
    expect(p.x(30)).toBe(p.x(23));
    expect(p.x(22)).not.toBe(p.x(23));
  });

  it('T13b: clone with internal fan-out/fan-in keeps every edge', () => {
    const pairs = new Set(railLayout(INTERNAL_FANOUT).landed.map(([a, b]) => `${a}>${b}`));
    for (const e of ['X[0]~walk>X[0]~a', 'X[0]~walk>X[0]~b', 'X[0]~a>X[0]~verify', 'X[0]~b>X[0]~verify']) {
      expect(pairs.has(e)).toBe(true);
    }
  });

  it('T13c: 30 clones + digest stay within 4 lanes; 10-step chain + digest is 1 line', () => {
    expect(railLayout(railRows(thirtyCloneDigest())).maxLane).toBeLessThanOrEqual(3);
    expect(railLayout(railRows(chainDigest(10))).maxLane).toBe(0);
  });

  it('T13d: trunk below a running forEach label carries only its upstream', () => {
    const { segments, lanes } = railLayout(GLOSSARY);
    const lbl = GLOSSARY.find((r) => r.key === 'chain-ln')!;
    const seg = segments.find((s) => s.lane0 === lanes.get('chain-ln') && s.row0 === lbl.index)!;
    expect(seg.carries).toEqual(['enum-ln']);
  });

  it('T13e: clone root branch carries upstream only, never sibling merged state', () => {
    const { curves } = railLayout(GLOSSARY);
    const root1 = GLOSSARY.find((r) => r.key === 'chain-ln[1]~walk')!;
    const branch = curves.find((k) => k.kind === 'in' && k.row === root1.index)!;
    expect(branch.carries).toEqual(['enum-ln']);
    expect(colourOf(GLOSSARY, branch.carries)).toBe('ok');
  });

  it('T13f: lines into and out of a collapsed wave survive', () => {
    const rows = railRows(collapsedWave());
    expect(rows.find((r) => r.key === 'd')!.parents).toEqual(['wave:1']);
    expect(rows.find((r) => r.key === 'wave:1')!.parents).toEqual(['a']);
    const pairs = railLayout(rows).landed.map(([a, b]) => `${a}>${b}`);
    expect(pairs).toContain('a>wave:1');
    expect(pairs).toContain('wave:1>d');
  });

  it('T13g & plain forEach: unexpanded container and plain forEach clones branch and merge', () => {
    const { curves: uCurves } = railLayout(UNEXPANDED);
    const row = UNEXPANDED.find((r) => r.key === 'X[1]')!.index;
    expect(uCurves.some((k) => k.kind === 'in' && k.row === row)).toBe(true);
    expect(uCurves.some((k) => k.kind === 'out' && k.row === row)).toBe(true);

    const { maxLane, curves: pCurves } = railLayout(PLAIN_FOREACH);
    expect(maxLane).toBe(1);
    expect(pCurves.filter((k) => k.kind === 'out')).toHaveLength(4);
  });

  it('computeRailLayout & nodeSubgraph render nodes/edges cleanly', () => {
    const tasks = [
      { id: 't1', state: 'ok', depth: 0 },
      { id: 't2', state: 'running', depth: 1, after: ['t1'] },
    ];
    const open = computeRailLayout(groupTasksByWave(tasks), new Set());
    expect(open.nodes).toHaveLength(2);
    expect(open.edges.length).toBeGreaterThan(0);
    expect(nodeSubgraph([{ id: 'g', state: 'ok' }, { id: 'g/a', state: 'ok', parent: 'g' }], 'g')).toHaveLength(2);
  });
});
