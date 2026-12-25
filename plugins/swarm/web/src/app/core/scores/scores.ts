import { PerfCell, PerfReportAspect, ReliabilityRow } from '../api/models';
import { humanLabel } from '../names';

const ASPECT_NAMES: Record<string, string> = {
  adherence: 'Followed the task',
  handoff: 'Handover',
  truthfulness: 'Accuracy',
  depth: 'Depth',
  discrimination: 'Judgement',
  code: 'Reading code',
  impl: 'Writing code',
  search: 'Search',
  web: 'Web',
  vision: 'Images',
  geometry: 'Geometry',
};
/** Below this many pieces of work, one failure moves the share by more than 5 points. */
export const FEW_JOBS = 20;
/** The server marks a score `provisional` below these: a model's own, and the one beside its cost. For words only. */
export const FEW_GRADES = 5;
export const FEW_COST_GRADES = 20;
/** How many models a list shows before "Show all". */
export const FIRST_MODELS = 15;
export const GRADES_HINT = "Grades in the model's most-graded skill";
export const COST_GRADES_HINT = `${GRADES_HINT}, counted for this provider alone`;

/** Grading can be off in the settings, or for the answer on screen, which may be older. */
export const gradingOn = (setting: boolean, answer: { grading?: boolean } | null | undefined): boolean => setting && answer?.grading !== false;

export const aspectName = (id: string): string => ASPECT_NAMES[id] ?? humanLabel(id);

export interface Scored {
  model: string;
  combined?: number | null;
  provisional?: boolean;
  supersededBy?: string | null;
}
export type Placed<T> = T & { place: number | null };
export interface ModelGroups<T> {
  ranked: Placed<T>[];
  few: Placed<T>[];
  replaced: Placed<T>[];
  ungraded: Placed<T>[];
}

/** Splits a list that is in score order. A model has a place when it has a score and no newer version, as the server counts it. */
export function groupModels<T extends Scored>(rows: readonly T[]): ModelGroups<T> {
  const groups: ModelGroups<T> = { ranked: [], few: [], replaced: [], ungraded: [] };
  let place = 0;
  for (const row of rows) {
    if (row.supersededBy) groups.replaced.push({ ...row, place: null });
    else if (row.combined == null) groups.ungraded.push({ ...row, place: null });
    else groups[row.provisional ? 'few' : 'ranked'].push({ ...row, place: ++place });
  }
  return groups;
}

export interface SkillRow {
  id: string;
  name: string;
  /** Graded cells by model. */
  cells: ReadonlyMap<string, PerfCell>;
  /** Models with enough grades, best first. */
  top: PerfCell[];
  best: string | null;
}

export function skillRows(report: readonly PerfReportAspect[], models: readonly { model: string }[]): SkillRow[] {
  const wanted = new Set(models.map((m) => m.model));
  return report.map(({ aspect, cells }) => {
    const graded = cells.filter((c) => wanted.has(c.model) && c.n > 0 && c.weighted != null);
    const top = graded.filter((c) => !c.provisional).sort((a, b) => b.weighted! - a.weighted!);
    return { id: aspect, name: aspectName(aspect), cells: new Map(graded.map((c) => [c.model, c])), top, best: top[0]?.model ?? null };
  });
}

/** Whole numbers around the scores, at least 2 apart. */
export function scoreScale(values: readonly (number | null | undefined)[]): [number, number] {
  const scores = values.filter((v) => v != null);
  if (!scores.length) return [0, 10];
  const high = Math.min(10, Math.max(Math.ceil(Math.max(...scores)), Math.floor(Math.min(...scores)) + 2));
  return [Math.max(0, Math.min(Math.floor(Math.min(...scores)), high - 2)), high];
}

/** Every outcome of the server's that is the model's own fault. */
export const WENT_WRONG = [
  ['wrong', 'wrong'],
  ['failed', 'failed'],
  ['timeout', 'timed out'],
  ['session-died', 'cut off'],
  ['not-capable', 'not able to do it'],
] as const;

export interface Trust {
  /** Part of the work that went wrong, 0 to 1. Null when none of it can be judged. */
  share: number | null;
  /** "12 wrong, 3 timed out, of 40". Empty when none of it can be judged. */
  said: string;
  /** Work lost to limits and faults, which says nothing about the model. */
  infra: number;
}

export function trustOf(row: ReliabilityRow): Trust {
  const counts = WENT_WRONG.map(([key, word]) => ({ n: row.byOutcome[key] ?? 0, word })).filter((c) => c.n > 0);
  const wrong = counts.reduce((sum, c) => sum + c.n, 0);
  const said = wrong ? [...counts.map((c) => `${c.n} ${c.word}`), `of ${row.total}`].join(', ') : row.total ? `None of ${row.total} went wrong` : '';
  return { share: row.total ? wrong / row.total : null, said, infra: row.infra ?? 0 };
}
