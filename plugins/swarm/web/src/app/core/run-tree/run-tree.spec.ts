import { describe, expect, it } from 'vitest';
import { TaskRow } from '../api/models';
import { filterOf } from '../live/agent-state';
import { TreeOptions, buildRunTree, chainName, dotY, placeOf } from './run-tree';

const t = (id: string, after: string[] = [], state = 'ok'): TaskRow => ({ id, after, state });
const opts = (o: Partial<TreeOptions> = {}): TreeOptions => ({ folds: new Map(), compact: false, filter: 'all', find: '', picked: null, ...o });
const names = (tasks: TaskRow[], o: Partial<TreeOptions> = {}) => buildRunTree(tasks, opts(o)).rows.map((r) => r.name);

/** walks × lenses, each a find then a verify, and a gate over everything: the shape of the reviews. */
const review = (walks: number, lenses: string[], state: (id: string) => string = () => 'ok'): TaskRow[] => {
  const out: TaskRow[] = [];
  for (let w = 0; w < walks; w++) {
    out.push(t(`walk-${w}`));
    for (const l of lenses) out.push(t(`find-${l}-${w}`, [`walk-${w}`]), t(`verify-${l}-${w}`, [`find-${l}-${w}`]));
  }
  out.push(t('gate', out.map((x) => x.id)));
  return out.map((x) => ({ ...x, state: state(x.id) }));
};
/** Tracks opened by hand, by the agent that starts each. */
const opened = (...roots: string[]) => ({ folds: new Map(roots.map((r) => [`track:${r}`, true] as const)) });
const LENSES = ['correctness', 'architecture', 'performance', 'coherence'];

describe('buildRunTree', () => {
  it('puts a join on the main rail and what follows it in its branch', () => {
    const rows = buildRunTree([t('a'), t('b'), t('join', ['a', 'b']), t('c', ['join'], 'failed'), t('d', ['join'])], opts(opened('join'))).rows;
    expect(rows.map((r) => [r.name, r.level])).toEqual([['a', 0], ['b', 0], ['join onwards', 0], ['join', 1], ['c', 1], ['d', 1]]);
  });

  it('heads each group as a numbered track, with the agent that opens it inside', () => {
    const rows = buildRunTree(review(2, ['correctness', 'performance']), opts(opened('walk-0', 'walk-1'))).rows;
    expect(rows.map((r) => [r.name, r.level])).toEqual([
      ['Track 1', 0], ['walk', 1], ['correctness', 1], ['performance', 1],
      ['Track 2', 0], ['walk', 1], ['correctness', 1], ['performance', 1],
      ['gate', 0],
    ]);
  });

  it('keeps the numbers where dropping them would give two lines one name', () => {
    expect(names([t('seed'), t('part-1', ['seed']), t('part-2', ['seed'])], opened('seed'))).toEqual(['Track 1', 'seed', 'part-1', 'part-2']);
  });

  it('gives an agent its own name when its line shares none', () => {
    const run = [t('seed-loop'), t('build-tree', ['seed-loop']), t('build-spend', ['build-tree'])];
    expect(placeOf(run, 'build-spend')).toEqual({ name: 'build-spend', track: '' });
    expect(names(run)).toEqual(['seed-loop +2']);
  });

  it('names an agent the way the tree does', () => {
    const run = review(2, ['correctness', 'performance']);
    expect(placeOf(run, 'verify-correctness-1')).toEqual({ name: 'correctness', track: 'Track 2' });
    expect(placeOf(run, 'walk-0')).toEqual({ name: 'walk', track: 'Track 1' });
    expect(placeOf(run, 'gate')).toEqual({ name: 'gate', track: '' });
  });

  it('shows find then verify as one row, in order', () => {
    const rows = buildRunTree([t('find-x'), t('verify-x', ['find-x'])], opts()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('x');
    expect(rows[0].tasks.map((x) => x.id)).toEqual(['find-x', 'verify-x']);
  });

  it('starts with every track folded, whatever its agents are doing', () => {
    for (const state of ['ok', 'running', 'failed']) {
      const rows = buildRunTree(review(2, LENSES, (id) => (id === 'find-coherence-1' ? state : 'ok')), opts()).rows;
      expect(rows.map((r) => [r.name, r.open])).toEqual([['Track 1', false], ['Track 2', false], ['gate', false]]);
    }
  });

  it('shows every line of an opened track in a run of up to 60 agents, in any state', () => {
    const both = opened('walk-0', 'walk-1');
    const lines = ['correctness', 'architecture', 'performance', 'coherence'];
    const all = [0, 1].flatMap((w) => [`Track ${w + 1}`, 'walk', ...lines]);
    expect(names(review(2, LENSES), both)).toEqual([...all, 'gate']);
    expect(names(review(2, LENSES, (id) => (id === 'find-coherence-1' ? 'failed' : 'ok')), both)).toEqual([...all, 'gate']);
  });

  it('over 60 agents, an opened track shows its failed lines first', () => {
    const rows = buildRunTree(review(7, LENSES, (id) => (id === 'find-coherence-1' ? 'failed' : 'ok')), opts(opened('walk-1'))).rows;
    expect(rows.slice(0, 4).map((r) => r.name)).toEqual(['Track 1', 'Track 2', 'coherence', 'Show 4 more']);
    expect(rows[0]).toMatchObject({ kind: 'branch', open: false });
    expect(rows[0].tasks).toHaveLength(9);
    expect(rows[0].chains).toHaveLength(5);
  });

  it('over 60 agents, an opened track shows its working lines first too', () => {
    const run = review(7, LENSES, (id) => (id === 'verify-coherence-1' ? 'running' : 'ok'));
    expect(names(run, opened('walk-1')).slice(0, 4)).toEqual(['Track 1', 'Track 2', 'coherence', 'Show 4 more']);
  });

  it('keeps 14 groups that each end in a join to two rows each', () => {
    const run = Array.from({ length: 14 }, (_, i) => [t(`a-${i}`), t(`b-${i}`, [`a-${i}`]), t(`c-${i}`, [`a-${i}`]), t(`join-${i}`, [`b-${i}`, `c-${i}`])]).flat();
    const rows = buildRunTree(run, opts()).rows;
    expect(rows.flatMap((r) => r.tasks)).toHaveLength(56);
    expect(rows.length).toBeLessThanOrEqual(28);
  });

  it('calls a group after a join only when the agents joined are in the run', () => {
    const run = [t('step', ['gone-1', 'gone-2']), t('x', ['step']), t('y', ['step'])];
    expect(names(run)).toEqual(['Track 1']);
  });

  it('folds nine calm rows of a long rail but not eight, and never hides a failure', () => {
    const flat = (n: number, bad: number) => Array.from({ length: n }, (_, i) => t(`up-${i}`, [], i === bad ? 'failed' : 'ok'));
    expect(names(flat(19, 9))).toEqual(['9 agents', 'up-9', '9 agents']);
    expect(names(flat(18, 8))).toEqual([...Array.from({ length: 9 }, (_, i) => `up-${i}`), '9 agents']);
    expect(names(flat(15, -1))).toHaveLength(15);
    expect(names(flat(19, 9), { folds: new Map([['stretch:up-0', true]]) })).toHaveLength(12);
    expect(names(flat(19, 9), { picked: 'up-3' })).toHaveLength(12);
  });

  it('lists a long run that is calm from end to end instead of folding it to one row', () => {
    expect(names(Array.from({ length: 72 }, (_, i) => t(`up-${i}`)))).toHaveLength(72);
  });

  it('keeps finished branches apart on a rail that already fits', () => {
    expect(names(review(12, LENSES))).toHaveLength(13);
  });

  it('keeps a fold made by hand whatever happens next', () => {
    const folds = new Map([['track:walk-0', false]]);
    const failing = review(2, LENSES, (id) => (id === 'find-coherence-0' ? 'failed' : 'ok'));
    expect(buildRunTree(failing, opts({ folds })).rows[0].open).toBe(false);
    expect(names(review(1, LENSES), { folds: new Map([['track:walk-0', true]]) })).toHaveLength(7);
  });

  it('opens the branch that holds a match and drops rows without one', () => {
    expect(names(review(3, LENSES), { find: 'coherence-2' })).toEqual(['Track 3', 'coherence']);
    const one = review(3, LENSES, (id) => (id === 'find-coherence-1' ? 'failed' : 'ok'));
    expect(names(one, { filter: 'failed' })).toEqual(['Track 2', 'coherence']);
  });

  it('with a state chosen, shows only the agents in that state', () => {
    const states: Record<string, string> = { 'find-coherence-0': 'running', 'verify-coherence-0': 'pending', 'verify-performance-0': 'running', gate: 'pending' };
    const run = [...review(1, LENSES, (id) => states[id] ?? 'ok'), t('find-alone', [], 'running'), t('verify-alone', ['find-alone'], 'pending')];
    for (const filter of ['working', 'waiting', 'done'] as const) {
      const rows = buildRunTree(run, opts({ filter })).rows;
      expect(rows.flatMap((r) => r.tasks).filter((x) => filterOf(x) !== filter)).toEqual([]);
      expect(rows.flatMap((r) => r.chains.flat()).filter((x) => filterOf(x) !== filter)).toEqual([]);
      const shown = rows.filter((r) => !r.open).flatMap((r) => r.tasks.map((x) => x.id));
      expect(shown.sort()).toEqual(run.filter((x) => filterOf(x) === filter).map((x) => x.id).sort());
    }
    const waiting = buildRunTree(run, opts({ filter: 'waiting' })).rows;
    expect(waiting.map((r) => [r.name, r.tasks.map((x) => x.id)])).toEqual([
      ['Track 1', ['verify-coherence-0']], ['coherence', ['verify-coherence-0']], ['gate', ['gate']], ['alone', ['verify-alone']],
    ]);
  });

  it('keeps the whole line for a name search', () => {
    const run = [t('find-x', [], 'running'), t('verify-x', ['find-x'], 'pending')];
    expect(buildRunTree(run, opts({ find: 'verify' })).rows[0].tasks.map((x) => x.id)).toEqual(['find-x', 'verify-x']);
  });

  it('opens the branch that holds the picked agent', () => {
    expect(names(review(7, LENSES), { picked: 'verify-coherence-1' }).slice(0, 4)).toEqual(['Track 1', 'Track 2', 'coherence', 'Show 4 more']);
  });

  it('survives a circle, an unknown dependency and an empty run', () => {
    expect(names([t('a', ['b']), t('b', ['a'])]).length).toBeGreaterThan(0);
    expect(buildRunTree([t('a', ['b']), t('b', ['a'])], opts()).rows.flatMap((r) => r.tasks)).toHaveLength(2);
    expect(names([t('a', ['gone'])])).toEqual(['a']);
    expect(buildRunTree([], opts())).toEqual({ rows: [], height: 0, rail: '' });
  });

  it('accounts for every agent exactly once', () => {
    const tasks = review(4, LENSES, (id) => (id.endsWith('-2') ? 'running' : 'ok'));
    const ids = buildRunTree(tasks, opts()).rows.filter((r) => !r.open).flatMap((r) => r.tasks.map((x) => x.id));
    expect([...ids].sort()).toEqual(tasks.map((x) => x.id).sort());
  });

  it('stacks rows without gaps and keeps each dot inside its row', () => {
    for (const compact of [false, true]) {
      const { rows, height } = buildRunTree(review(3, LENSES, (id) => (id === 'find-coherence-1' ? 'failed' : 'ok')), opts({ compact }));
      let y = 0;
      for (const r of rows) {
        expect(r.top).toBe(y);
        expect(dotY(r)).toBeGreaterThan(r.top);
        expect(dotY(r)).toBeLessThan(r.top + r.height);
        y += r.height;
      }
      expect(height).toBe(y);
    }
  });

  it('names a line by what its agents share', () => {
    expect(chainName([t('find-correctness-1'), t('verify-correctness-1')])).toBe('correctness-1');
    expect(chainName([t('seed-1'), t('build-1')])).toBe('seed-1 +1');
  });
});
