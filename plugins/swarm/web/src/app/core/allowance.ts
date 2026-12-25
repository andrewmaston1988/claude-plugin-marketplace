import { UsageEntry, UsageLimit, UsageResponse } from './api/models';
import { PROVIDER_KEY, agoText } from './format';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
/** Per cent left at which a limit turns red, then amber. */
export const LOW = 20;
export const WARN = 40;
const SPAN: Record<string, number> = { m: 1, h: 60, d: 1440 };

export function spanMins(w: string | null | undefined): number | null {
  const m = /^(\d+)([mhd])$/.exec(w ?? '');
  return m ? Number(m[1]) * SPAN[m[2]] : null;
}

export function spanOf(l: UsageLimit): number | null {
  const k = l.kind ?? '';
  if (k === 'session') return 0;
  if (k === 'weekly' || k.startsWith('weekly_')) return 1440;
  return spanMins(l.window);
}

function accountLimits(limits: readonly UsageLimit[]): UsageLimit[] {
  const unscoped = limits.filter((l) => !l.scope);
  return unscoped.length ? unscoped : [...limits];
}

export function pickLimit(u: UsageEntry, week: boolean): UsageLimit | null {
  const limits = accountLimits(u.limits ?? []);
  if (!limits.length) return null;
  const fits = (l: UsageLimit): boolean => {
    const k = l.kind ?? '';
    if (k === 'session') return !week;
    if (k === 'weekly' || k.startsWith('weekly_')) return week;
    const span = spanMins(l.window);
    return span != null && (span >= 1440) === week;
  };
  const worst = (ls: UsageLimit[]): UsageLimit | null =>
    [...ls].sort((a, b) => b.percent - a.percent)[0] ?? null;
  return worst(limits.filter(fits));
}

export function exhaustedLimitForTab(u: UsageEntry, week: boolean): UsageLimit | null {
  if (u.state !== 'exhausted') return null;
  const tabSpan = week ? 1440 : 0;
  const limits = accountLimits(u.limits ?? []);
  const spent = limits.filter((l) => l.percent >= 100);
  const candidates = spent.length ? spent : limits;
  const reaching = candidates.filter((l) => (spanOf(l) ?? 0) >= tabSpan);
  if (!reaching.length) return null;
  return reaching[reaching.length - 1];
}

export function formatReset(iso: string | null | undefined, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const diffDays = (ms - nowMs) / 86_400_000;
  if (diffDays >= 6) {
    return `resets ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`;
  }
  return `resets ${DAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface Allowance {
  left: number;
  tone: 'ok' | 'warn' | 'bad';
  /** "resets Sat 08:00", or empty. */
  reset: string;
}

export interface AllowanceRow {
  provider: string;
  week: Allowance | null;
  session: Allowance | null;
  /** Limits on part of the account, such as one model. */
  scoped: (Allowance & { name: string })[];
  /** Why there is no reading. */
  note: string;
  /** "Read 2 h ago", when the reading is old. */
  readAgo: string;
}

function allowance(percent: number, resetsAt: string | null | undefined, now: number): Allowance {
  const left = Math.max(0, Math.min(100, Math.round(100 - percent)));
  return { left, tone: left <= LOW ? 'bad' : left <= WARN ? 'warn' : 'ok', reset: formatReset(resetsAt, now) ?? '' };
}

/** A longer limit that is used up leaves nothing in a shorter one. */
function windowOf(u: UsageEntry, week: boolean, now: number): Allowance | null {
  const limit = pickLimit(u, week);
  if (!limit) return null;
  const spent = exhaustedLimitForTab(u, week);
  return spent ? allowance(100, spent.resetsAt ?? limit.resetsAt, now) : allowance(limit.percent, limit.resetsAt, now);
}

const sentence = (text: string): string => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

function readAgo(u: UsageEntry, now: number): string {
  if (u.provenance !== 'stale' && u.state !== 'stale') return '';
  const at = u.asOf ? Date.parse(u.asOf) : (u.fetchedAt ?? NaN);
  return Number.isFinite(at) && at <= now ? `Read ${agoText(at, now)}` : 'Not a fresh reading';
}

function rowOf(u: UsageEntry, now: number): AllowanceRow {
  const limits = u.limits ?? [];
  const week = windowOf(u, true, now);
  const session = windowOf(u, false, now);
  const scoped = limits.some((l) => !l.scope)
    ? limits.filter((l) => l.scope).map((l) => ({ ...allowance(l.percent, l.resetsAt, now), name: l.scope! }))
    : [];
  const why = [`Could not be read${u.reason ? `: ${u.reason}` : ''}`, u.refresh ?? ''].filter(Boolean).map(sentence).join(' ');
  return { provider: u.provider, week, session, scoped, note: week || session || scoped.length ? '' : why, readAgo: readAgo(u, now) };
}

/** One row for each provider, the one with least left this week first. Those without a weekly reading come last. */
export function allowanceRows(usage: UsageResponse | null, now: number): AllowanceRow[] {
  const rows = new Map<string, AllowanceRow>();
  const add = (row: AllowanceRow) => {
    const key = PROVIDER_KEY(row.provider);
    if (!rows.has(key)) rows.set(key, row);
  };
  for (const u of usage?.usages ?? []) add(rowOf(u, now));
  for (const [provider, reason] of Object.entries(usage?.errors ?? {})) add(rowOf({ provider, reason }, now));
  const order = (row: AllowanceRow) => row.week?.left ?? 101;
  return [...rows.values()].sort((a, b) => order(a) - order(b) || a.provider.localeCompare(b.provider));
}
