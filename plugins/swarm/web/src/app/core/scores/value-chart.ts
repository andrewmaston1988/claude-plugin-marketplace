import { CostBest, CostSectionRow } from '../api/models';
import { fmtMult, modelLabel } from '../live/live-math';
import { scoreScale } from './scores';

export interface ChartPoint {
  model: string;
  name: string;
  row: CostSectionRow;
  /** Per cent from the left and from the top. */
  left: number;
  top: number;
  best: boolean;
  picked: boolean;
  provisional: boolean;
}
export type LabelSide = 'right' | 'left' | 'above' | 'below';
export interface ChartLabel {
  name: string;
  left: number;
  top: number;
  side: LabelSide;
  /** Its edges in pixels: left, top, right, bottom. */
  box: Box;
}
export interface ValueChart {
  points: ChartPoint[];
  /** Points of an SVG line in a 100 by 100 box. */
  line: string;
  labels: ChartLabel[];
  /** Models without a cost or a score. */
  left: number;
  xEnds: [string, string];
  yEnds: [number, number];
}
type Box = [number, number, number, number];

const PAD = 5;
const CHAR = 7.4;
const LINE = 18;
const GAP = 11;
const DOT = 6;

const hit = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

function boxAt(side: LabelSide, x: number, y: number, wide: number): Box {
  if (side === 'right') return [x + GAP, y - LINE / 2, x + GAP + wide, y + LINE / 2];
  if (side === 'left') return [x - GAP - wide, y - LINE / 2, x - GAP, y + LINE / 2];
  if (side === 'above') return [x - wide / 2, y - GAP - LINE, x + wide / 2, y - GAP];
  return [x - wide / 2, y + GAP, x + wide / 2, y + GAP + LINE];
}

/** Places models by cost and score. `width` is the narrowest the chart is drawn: labels that fit there fit when it is wider. */
export function placePoints(rows: readonly CostSectionRow[], opts: { width: number; height: number; picked: string | null; best: CostBest | null }): ValueChart {
  const placed = rows.filter((r) => r.weighted != null && r.multiplier != null && r.multiplier > 0);
  const left = rows.length - placed.length;
  if (!placed.length) return { points: [], line: '', labels: [], left, xEnds: ['', ''], yEnds: [0, 10] };

  const costs = placed.map((r) => r.multiplier!);
  const [cheap, dear] = [Math.min(...costs), Math.max(...costs)];
  const [low, high] = scoreScale(placed.map((r) => r.weighted));
  const span = Math.log(dear / cheap);
  const points = placed.map((row): ChartPoint => ({
    model: row.model,
    name: modelLabel(row.model),
    row,
    left: span ? PAD + (Math.log(row.multiplier! / cheap) / span) * (100 - 2 * PAD) : 50,
    top: PAD + ((high - row.weighted!) / (high - low)) * (100 - 2 * PAD),
    best: row.model === opts.best?.model,
    picked: row.model === opts.picked,
    provisional: row.provisional,
  }));
  const frontier = points.filter((p) => p.row.onFrontier).sort((a, b) => a.left - b.left);

  const px = (p: ChartPoint) => [(p.left / 100) * opts.width, (p.top / 100) * opts.height] as const;
  const dots = points.map((p): Box => {
    const [x, y] = px(p);
    return [x - DOT, y - DOT, x + DOT, y + DOT];
  });
  const labels: ChartLabel[] = [];
  for (const p of new Set([...points.filter((q) => q.picked), ...points.filter((q) => q.best), ...frontier])) {
    const [x, y] = px(p);
    const taken = [...dots, ...labels.map((l) => l.box)];
    for (const side of ['above', 'below', 'left', 'right'] as const) {
      const box = boxAt(side, x, y, p.name.length * CHAR);
      if (box[0] < 0 || box[1] < 0 || box[2] > opts.width || box[3] > opts.height || taken.some((t) => hit(box, t))) continue;
      labels.push({ name: p.name, left: p.left, top: p.top, side, box });
      break;
    }
  }
  return { points, line: frontier.map((p) => `${p.left},${p.top}`).join(' '), labels, left, xEnds: [fmtMult(cheap), fmtMult(dear)], yEnds: [low, high] };
}
