import { PerfCell, PerfOverallRow } from '../../core/api/models';
import { fmtScore } from '../../core/live/live-math';

export const OUTCOME_COLOR: Record<string, string> = {
  completed: '#3987e5',
  wrong: '#d95926',
  failed: '#199e70',
  timeout: '#c98500',
  'session-died': '#d55181',
  'not-capable': '#008300',
  infra: '#9aa0b1',
};
export const OUTCOME_ORDER = Object.keys(OUTCOME_COLOR);

export function scorePct(v: number | null | undefined): number {
  return Math.max(0, Math.min(100, ((v ?? 0) / 10) * 100));
}

export function outcomeVal(m: { infra?: number; byOutcome: Record<string, number> }, o: string): number {
  return o === 'infra' ? (m.infra ?? 0) : (m.byOutcome[o] ?? 0);
}

export type CompactScreen = 'rank' | 'leaders';

export function readPerfCompact(screen: CompactScreen): boolean {
  const fallback = screen === 'leaders';
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(`swarm.perfCompact.${screen}`);
    if (raw === null) return fallback;
    return raw === '1' || raw === 'true';
  } catch {
    return fallback;
  }
}

export function writePerfCompact(screen: CompactScreen, value: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`swarm.perfCompact.${screen}`, value ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export interface RankedItem<T> {
  row: T;
  pos: number | string;
  place: number;
  superseded: boolean;
}

export function rankWithSuperseded<T extends { superseded?: boolean; supersededBy?: string | null }>(
  rows: readonly T[],
  includeSuperseded: boolean,
): RankedItem<T>[] {
  const out: RankedItem<T>[] = [];
  let rank = 0;
  for (const row of rows) {
    const sup = !!(row.superseded || row.supersededBy);
    if (sup && !includeSuperseded) continue;
    if (sup) {
      out.push({ row, pos: '·', place: 0, superseded: true });
    } else {
      rank += 1;
      out.push({ row, pos: rank, place: rank <= 3 ? rank : 0, superseded: false });
    }
  }
  return out;
}

export function ragColorForRank(rank: number | null, ofCount: number): string | null {
  if (rank == null || rank <= 3) return null;
  const t = ofCount > 4 ? Math.max(0, Math.min(1, (rank - 4) / (ofCount - 4))) : 0;
  const lerp = (a: number, b: number, f: number) => Math.round(a + (b - a) * f);
  const [r, g, b] = t <= 0.5
    ? [lerp(0x4f, 0xe0, t * 2), lerp(0xc9, 0xaa, t * 2), lerp(0x8a, 0x4e, t * 2)]
    : [lerp(0xe0, 0xe8, (t - 0.5) * 2), lerp(0xaa, 0x77, (t - 0.5) * 2), lerp(0x4e, 0x6a, (t - 0.5) * 2)];
  return `rgb(${r}, ${g}, ${b})`;
}

export interface CellSubMeta {
  lead: string;
  tags: string[];
}

export function formatCellSub(cell: Pick<PerfCell, 'n' | 'mean' | 'wrong' | 'wtds' | 'provisional' | 'supersededBy' | 'pitch'>): CellSubMeta {
  const parts = [`n=${cell.n}`];
  if (cell.mean != null) parts.push(`mean ${fmtScore(cell.mean)}`);
  if (cell.wrong != null && cell.wrong > 0) parts.push(`${Math.round(cell.wrong * 100)}% wrong`);
  if (cell.wtds && Object.keys(cell.wtds).length > 0) {
    const w = Object.entries(cell.wtds)
      .map(([k, v]) => `${k} ${fmtScore(v)}`)
      .join(', ');
    parts.push(w);
  }
  if (cell.pitch) parts.push(cell.pitch);

  const tags: string[] = [];
  if (cell.provisional) tags.push('provisional n<5');
  if (cell.supersededBy) tags.push(`superseded by ${cell.supersededBy}`);
  return { lead: parts.join(' · '), tags };
}

export function formatOverallSub(row: PerfOverallRow): CellSubMeta {
  const parts = [`n=${row.n}`];
  if (row.wtds && Object.keys(row.wtds).length > 0) {
    const w = Object.entries(row.wtds)
      .map(([k, v]) => `${k} ${fmtScore(v)}`)
      .join(', ');
    parts.push(w);
  }
  const tags: string[] = [];
  if (row.provisional) tags.push('provisional n<5');
  if (row.supersededBy) tags.push(`superseded by ${row.supersededBy}`);
  else if (row.superseded) tags.push('superseded');
  return { lead: parts.join(' · '), tags };
}
