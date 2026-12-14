// The rendering half of usage.mjs: figure lines, provenance banners and the
// notable-lines verdicts, all drawn from normalized snapshots. Split out so
// usage.mjs stays under the 500-line gate; usage.mjs re-exports every name.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ICU's en-GB short month renders "Sept"; hand-rolled names keep
// the three-letter line shape.
export function formatResetTime(iso, { timeZone } = {}) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const month = MONTHS[Number(get("month")) - 1];
  return `${get("weekday")} ${Number(get("day"))} ${month}, ${get("hour")}:${get("minute")}`;
}

// `<provider> <kind>: <pct>% — resets <when>` — the line shape `quota` already
// printed for Anthropic, now every provider's.
//
// The provider is already the line's first token, so a bucket that restates it
// renders it once — in a leading `kind` token or in the scope. Anthropic's rows
// read clean today only because its bucket names happen not to repeat
// "anthropic"; Codex's `codex primary (codex)` does, three times over.
function restatesProvider(provider, value) {
  return typeof value === "string" && value.toLowerCase() === String(provider).toLowerCase();
}

// `codex primary` -> `primary`; a bare `codex` -> nothing at all.
function stripProviderPrefix(provider, kind) {
  const prefix = `${provider} `;
  if (restatesProvider(provider, kind)) return "";
  return kind.toLowerCase().startsWith(prefix.toLowerCase()) ? kind.slice(prefix.length) : kind;
}

// Compact and coarse on purpose: the reader needs "minutes or days", not the
// seconds. One character of unit, because this rides inside a figure line.
function ageText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

// One wording for the age of a reading this process did not fetch, so the banner
// and the figures beneath it can never drift. `lastSeen` is what the ollama
// reader banks; a reading straight out of the shared cache carries `fetchedAt`
// instead. Both are numbers — an absent one makes no claim about age.
function staleAge(usage, now) {
  const at = usage?.lastSeen ?? usage?.fetchedAt;
  return usage?.provenance === "stale" && typeof at === "number" ? ageText(now - at) : "";
}

export function staleAgeMark(usage, now) {
  const age = staleAge(usage, now);
  return age ? `stale · read ${age} ago` : "";
}

export function staleNotes(usage, now) {
  return [staleAgeMark(usage, now), holdNote(usage, { now })].filter(Boolean);
}

// The one wording for a reading the endpoint's Retry-After is holding. Every
// surface prints this and nothing else: the reader's reflex on "exhausted" is to
// go and fix it, and under a hold there is nothing to fix — only a time to wait.
export function holdNote(usage, { now = Date.now(), timeZone } = {}) {
  if (usage?.provenance !== "stale" || !(usage.retryAfter > now)) return "";
  const until = formatResetTime(new Date(usage.retryAfter).toISOString(), { timeZone });
  return `usage endpoint answered ${usage.reason ?? "a refusal"}, re-checked after ${until} — ` +
    `the last good reading, nothing to fix`;
}

// The mark travels with the number the reader acts on rather than on a banner
// they may scroll past: a reading past its TTL that this process did not fetch
// says so on every figure drawn from it. Live and freshly-cached readings add
// nothing — freshness is the quiet case.
function staleSuffix(usage, now = Date.now()) {
  const mark = staleAgeMark(usage, now);
  return mark ? ` · ${mark}` : "";
}

export function usageLines(usages, { timeZone, now = Date.now() } = {}) {
  const lines = [];
  for (const u of usages) {
    const stale = staleSuffix(u, now);
    for (const l of u.limits) {
      const kind = stripProviderPrefix(u.provider, l.kind);
      const scope = l.scope && !restatesProvider(u.provider, l.scope) && l.scope !== kind ? l.scope : null;
      const label = [kind, l.window && `(${l.window})`, scope && `(${scope})`].filter(Boolean).join(" ");
      const formatted = formatResetTime(l.resetsAt, { timeZone });
      const resets = formatted ? ` — resets ${formatted}` : "";
      const name = u.provider === "anthropic" ? "claude" : u.provider;
      lines.push(`${name}${label ? ` ${label}` : ""}: ${l.percent}%${resets}${stale}`);
    }
  }
  return lines;
}

// Stale readings need a visible banner even when the cache recorded no failure reason.
const REASON_TITLES = {
  "no-cookie": "No Cookie",
  "expired-cookie": "Cookie Expired",
  "network-error": "Network Error",
  timeout: "Fetch Timed Out",
  unparseable: "Page Unreadable",
  "stale-rate-card": "Stale Rate Card",
};

export function provenanceBanner(usage, { now = Date.now() } = {}) {
  if (!usage?.provenance || usage.provenance === "live") return [];
  if (!usage.reason && usage.provenance !== "stale") return [];
  const title = REASON_TITLES[usage.reason] ?? "Usage Unread";
  // Legacy headroom callers pass the raw Ollama reading before normalization.
  const provider = usage.provider || "ollama";
  const refresh = usage.refresh ?? (provider === "ollama"
    ? `    Refresh: swarm ollama-usage --cookie '<value>'${usage.cookiePath ? `   (writes ${usage.cookiePath})` : ""}`
    : `    Refresh: swarm usage --provider ${provider}`);
  // A rate card is a published price table, not a cached usage reading, so it
  // gets its own sentence rather than the shared cached wording: the reader's
  // next action is re-reading ONE provider's card, so the line has to name which.
  if (usage.reason === "stale-rate-card") {
    const lastRead = usage.lastSeen ? ` — last read ${new Date(usage.lastSeen).toISOString()}` : "";
    return [`/!\\ ${title} — ${provider}'s published prices are past their re-read date${lastRead}.`, refresh];
  }
  if (usage.provenance === "cached") {
    const lastSeen = usage.lastSeen ? `  last seen: ${new Date(usage.lastSeen).toISOString()}` : "";
    return [`/!\\ ${title} — figures below are cached.${lastSeen}`, refresh];
  }
  // Stale: the figures are the last ones banked. A banked failure means a
  // refresh was asked for and the provider did not answer; without one, nothing
  // tried, and claiming a failed refresh would be a lie the reader acts on.
  // Distinct from `cached`, which is a reading that may be perfectly fresh.
  if (usage.provenance === "stale") {
    // An age, never an ISO stamp: "read 3h ago" is what tells the reader whether
    // to act, and it is the same wording the figures below already carry.
    const mark = staleAgeMark(usage, now);
    const claim = usage.reason
      ? `the refresh did not answer.${mark ? `  ${mark}` : ""}`
      : `not refreshed${mark ? ` for ${staleAge(usage, now)}` : ""}.`;
    // The refresh line is a lie while the endpoint's own hold is armed: the
    // hold's end goes where the fix would have been named.
    const hold = holdNote(usage, { now });
    return [`/!\\ ${title} — figures below are the last reading; ${claim}`, hold ? `    ${hold}` : refresh];
  }
  // A partial read DID fetch this process — saying "no cached reading available"
  // over figures that just arrived live would be a lie the reader acts on.
  if (usage.provenance === "partial") {
    return [`/!\\ Partial Reading — ${usage.reason}. Figures shown are live; the rest of the reading did not answer.`, refresh];
  }
  return [`/!\\ ${title} — no cached reading available.`, refresh];
}

// `weekly` (Ollama, Cursor, Antigravity, Anthropic's per-model bucket) and
// `weekly_all` / `weekly_scoped` (Anthropic's account windows) are the same
// window to the reader: the week, whichever name the provider gave it.
function isWeeklyKind(kind) {
  return typeof kind === "string" && /week/i.test(kind);
}

// What a session needs told WITHOUT being asked: a provider that cannot take
// work now, or a figure whose provenance is not this process's own fetch. A
// healthy — or live-fetched — provider adds nothing beyond its figures; the
// standing block is instruction, and unprompted noise beside it trains the
// reader to skip the whole thing.
export function notableLines(usages, { timeZone, now = Date.now() } = {}) {
  const lines = [];
  for (const u of usages) {
    lines.push(...provenanceBanner(u, { now }));
    // A stale reading's figures are the last anyone saw, so no verdict rides on
    // them — and a refusal-shaped line beside the hold contradicts "nothing to fix".
    if (u.provenance === "stale") continue;
    if (u.state === "exhausted") {
      // Name the limit actually spent, from every kind the reading carries: a
      // session-only 100% is not the week gone, Anthropic's account week is
      // `weekly_all`, and Codex's own window may be known only by its id. Each
      // wording keeps that limit's own reset.
      //
      // An unscoped limit (account-wide session, `weekly_all`) blocks every
      // leaf; a scoped one (`weekly_scoped`, a model's own bucket) blocks only
      // its model. So the account-wide limits are tried first: a spent
      // Fable-scoped week must not outrank a spent account session. Within a
      // tier the old order stands — week, then session, then whatever reported.
      const widest = (pool) => pool.find((l) => isWeeklyKind(l.kind))
        ?? pool.find((l) => l.kind === "session")
        ?? pool[0];
      const spent = u.limits.filter((l) => l.percent >= 100);
      const chosen = widest(spent.filter((l) => !l.scope))
        ?? widest(spent)
        // A provider-reported exhausted flag with nothing at 100% falls back to
        // the window the verdict has always named, then to anything reported.
        ?? widest(u.limits.filter((l) => !l.scope))
        ?? widest(u.limits);
      // Say which window and scope was chosen, with the figure lines' collapse:
      // a kind or scope that restates the provider is the provider already
      // printed at the head of the line.
      const kind = stripProviderPrefix(u.provider, chosen?.kind ?? "");
      const scope = chosen?.scope && !restatesProvider(u.provider, chosen.scope) && chosen.scope !== kind
        ? chosen.scope : null;
      const detail = [chosen?.window, scope].filter(Boolean);
      const qualifier = detail.length ? ` (${detail.join(", ")})` : "";
      const what = !chosen || isWeeklyKind(chosen.kind)
        ? `weekly allowance exhausted${qualifier}`
        : chosen.kind === "session"
          ? `session limit exhausted${qualifier}`
          // A provider-named bucket whose only name is its window ("codex, 3h").
          : !kind && chosen.window
            ? `${chosen.window} limit exhausted${scope ? ` (${scope})` : ""}`
            : `${[kind || chosen.kind, chosen.window && `(${chosen.window})`]
              .filter(Boolean).join(" ")} limit exhausted${scope ? ` (${scope})` : ""}`;
      const formatted = formatResetTime(chosen?.resetsAt, { timeZone });
      lines.push(`${u.provider}: ${what}${formatted ? `, resets ${formatted}` : ""}`);
      continue;
    }
    // A full session bar blocks dispatch RIGHT NOW even while the weekly verdict
    // is healthy, and it resets in hours rather than days — worth a line, not a
    // verdict change.
    const session = u.limits.find((l) => l.kind === "session");
    if (session && session.percent >= 100) {
      const formatted = formatResetTime(session.resetsAt, { timeZone });
      lines.push(`${u.provider}: session limit reached${formatted ? `, resets ${formatted}` : ""}`);
    }
  }
  return lines;
}
