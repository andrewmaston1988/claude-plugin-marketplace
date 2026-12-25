import { TokenCounts } from './api/models';

export const workTokens = (t: number | TokenCounts | null | undefined): number => {
  if (t == null) return 0;
  if (typeof t === 'number') return Number.isFinite(t) ? t : 0;
  if (t.input == null && t.output == null && t.cacheCreation == null && typeof t.total === 'number') {
    return t.total;
  }
  return (t.input ?? 0) + (t.output ?? 0) + (t.cacheCreation ?? 0);
};

/** "45s", "2m 5s", "38m", "1h 5m". */
export const shortDur = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 10) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
};

export const fmtTok = (n: number | TokenCounts | null | undefined): string => {
  const v = workTokens(n);
  if (!v) return '–';
  if (v >= 999_500) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${Math.round(v / 1e3)}k`;
  return String(v);
};

export const fmtScore = (v: number | null | undefined): string =>
  v == null ? '–' : v.toFixed(2);

export const fmtMult = (m: number | null | undefined): string =>
  m == null ? '–' : `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}×`;

export const agoText = (ms: number, now: number): string => {
  const s = Math.round((now - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  const [min, h] = [Math.round(s / 60), Math.round(s / 3600)];
  if (min < 60) return `${min} min ago`;
  if (h < 24) return `${h} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};

const LOCALE = 'en-GB';

/** "27 Dec" */
export const dayMonth = (at: Date): string => at.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' });

/** "13:05" today, "Thu 19:06" in the last six days, "12 Dec, 19:06" before: a week ago the day would have the name of today. */
export const whenText = (ms: number, now: number): string => {
  const [at, today] = [new Date(ms), new Date(now)];
  const time = at.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === today.toDateString()) return time;
  return now - ms < 6 * 86_400_000
    ? `${at.toLocaleDateString(LOCALE, { weekday: 'short' })} ${time}`
    : `${dayMonth(at)}, ${time}`;
};

/** A cloud model without its date and suffix, for an agent's row: one run seldom uses two versions of a model. */
export const baseModel = (m: string | null | undefined): string =>
  (m ?? '').replace(/(:|-)(\d+-)?cloud$/, '');

/** A model's name where models stand side by side: two dated versions of one model keep their dates. */
export const modelLabel = (model: string): string => model.replace(/[:-]cloud$/, '');

/** The server's reason for "best value", with models named as they are everywhere else. */
export const claimText = (claim: string): string => claim.replace(/[:-]cloud\b/g, '');

export const PROVIDER_KEY = (raw: string | null | undefined): string => {
  const s = (raw ?? '').toLowerCase();
  if (s.includes('claude') || s.includes('anthropic')) return 'claude';
  if (s.includes('codex') || s.includes('openai')) return 'codex';
  if (s.includes('cursor')) return 'cursor';
  if (s.includes('antigravity') || s.includes('gemini')) return 'antigravity';
  if (s.includes('ollama')) return 'ollama';
  return s || 'unknown';
};
