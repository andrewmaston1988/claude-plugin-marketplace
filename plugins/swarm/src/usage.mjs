// One answer to one question: how much headroom does each provider have right
// now? Claude and every cloud provider reach this module in the SAME shape,
// so `quota`, the standing-mode hook and anything later all read one source.
//
// The shape is `parseUsageLimits`'s, because it already fits: a provider is a
// name, a verdict, and a list of limit windows. Ollama's session/weekly bars
// normalise INTO it rather than growing a parallel vocabulary — adding a second
// cloud provider is then one reader, not another command and another cache and
// another warning string.
//
// Split as the rest of this plugin splits: `normalize*` are pure over a reading;
// the disk lives in `readCachedUsage` and the Codex cache pair below. The former
// is called from a UserPromptSubmit hook, so it must never fetch, never block and
// never throw; a provider it cannot read is `unknown` and says nothing at all.
import { providerUsageSnapshot } from "./contracts.mjs";
import { cachedUsageReading, writeUsageReading, quotaTtlMs } from "./usage-cache.mjs";
// The one read-side map for the values swarm persisted before the rename, kept
// beside the usage reader so every surface reaches it through this module.
export { normalizeLegacyName } from "./legacy-names.mjs";
// Rendering lives in usage-render.mjs; re-exported so callers keep one import.
export * from "./usage-render.mjs";

// A limit window, uniform across providers. `scope` is Claude's per-model
// bucket; cloud providers have no equivalent and leave it null. `window` is the
// duration the bucket covers, when the provider states one — a LABEL for what
// the bucket measures, never a mapping onto another provider's vocabulary.
function limit(kind, percent, resetsAt, scope = null, window = null) {
  return { kind, percent, resetsAt: resetsAt ?? null, scope, window };
}

function asOf(value = Date.now()) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function snapshot(provider, buckets, { source = "unknown", provenance = "none", reason, retryAfter, asOf: at = Date.now() } = {}) {
  return providerUsageSnapshot({
    provider, buckets, source, provenance,
    ...(reason ? { reason } : {}),
    ...(retryAfter != null ? { retryAfter } : {}),
    asOf: asOf(at),
  });
}

const none = (provider, options = {}) => ({
  ...snapshot(provider, [], options),
  provider,
  state: "unknown",
  limits: [],
});

// Pure over `parseUsageLimits`'s output (the `result` half of the quota cache,
// or a fresh fetch).
export function normalizeClaude(parsed, options = {}) {
  if (!parsed?.limits?.length) return none("claude", { source: "claude-oauth-usage", ...options });
  const limits = parsed.limits.map((l) => limit(l.kind, l.percent, l.resetsAt, l.scope ?? null));
  return {
    ...snapshot("claude", limits, {
      source: "claude-oauth-usage",
      provenance: options.provenance || "live",
      asOf: options.asOf,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.retryAfter != null ? { retryAfter: options.retryAfter } : {}),
    }),
    provider: "claude",
    state: parsed.exhausted ? "exhausted" : "ok",
    limits,
    // The mark reads a NUMBER; `asOf` beside it is the ISO form of the same instant.
    ...(options.fetchedAt != null && { fetchedAt: options.fetchedAt }),
  };
}

// Pure over `readUsage`'s output. Provenance fields ride through so the
// banner can be worded from the SAME shape every consumer holds.
export function normalizeOllama(reading, options = {}) {
  if (!reading || reading.state === "unknown") return none("ollama", { source: "ollama-settings", ...options });
  const limits = [];
  if (typeof reading.sessionPctUsed === "number") {
    limits.push(limit("session", reading.sessionPctUsed, reading.sessionResetsAt));
  }
  if (typeof reading.weeklyPctUsed === "number") {
    limits.push(limit("weekly", reading.weeklyPctUsed, reading.resetsAt ?? reading.weeklyResetsAt));
  }
  return {
    ...snapshot("ollama", limits, {
      source: options.source || "ollama-settings",
      provenance: options.provenance || reading.provenance || "live",
      asOf: options.asOf || reading.fetchedAt,
    }),
    provider: "ollama",
    state: reading.state,
    limits,
    ...(reading.provenance !== undefined && { provenance: reading.provenance }),
    ...(reading.reason != null && { reason: reading.reason }),
    ...(reading.lastSeen != null && { lastSeen: reading.lastSeen }),
    ...(reading.cookiePath != null && { cookiePath: reading.cookiePath }),
  };
}

// Cursor's pool is the whole account's billing cycle, shared with the editor and
// every other Cursor surface, so it is labelled `account-wide`, never a leaf's own
// spend. A failed read is `unknown` with a reason and a re-save refresh line; it
// never prints 0%.
const CURSOR_PROVENANCE = ["live", "cached", "stale", "unknown"];

export function normalizeCursor(reading, options = {}) {
  if (!reading?.pool) return none("cursor", { source: "cursor-usage", ...options });
  const { percentUsed, resetAt } = reading.pool;
  const provenance = CURSOR_PROVENANCE.includes(reading.pool.provenance) ? reading.pool.provenance : "unknown";
  const counted = typeof percentUsed === "number" && provenance !== "unknown";
  const error = reading.error;
  const reason = (typeof error === "string" ? error : error?.reason) || (counted ? undefined : "unreadable");
  const limits = counted ? [limit("weekly", Math.round(percentUsed), resetAt ?? null, "account-wide")] : [];
  return {
    ...snapshot("cursor", [], { source: "cursor-usage", provenance, reason, asOf: reading.fetchedAt ?? options.asOf }),
    provider: "cursor",
    state: !counted ? "unknown" : percentUsed >= 100 ? "exhausted" : "ok",
    limits,
    refresh: "    Refresh: swarm cursor-usage --cookie '<value>'",
    ...(reading.tokensByModel && { tokensByModel: reading.tokensByModel }),
    ...(reading.nonSeatable && { nonSeatable: reading.nonSeatable }),
  };
}

export function antigravityExhausted(buckets, now = Date.now()) {
  const at = typeof now === "function" ? now() : (typeof now === "number" ? now : Date.now());
  for (const b of buckets || []) {
    if (!b || (b.kind !== "session" && b.kind !== "weekly")) continue;
    const resetMs = b.resetsAt ? Date.parse(b.resetsAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs <= at) continue;
    const exhausted = typeof b.remainingFraction === "number"
      ? b.remainingFraction <= 0
      : typeof b.percent === "number" && b.percent >= 100;
    if (exhausted) return true;
  }
  return false;
}

export function normalizeAntigravity(reading, options = {}) {
  const source = reading?.provider === "antigravity" && Array.isArray(reading.buckets)
    ? reading : { provider: "antigravity", buckets: [] };
  const limits = [];
  for (const b of source.buckets) {
    if (!b || (b.kind !== "session" && b.kind !== "weekly")) continue;
    if (typeof b.percent !== "number" || !Number.isFinite(b.percent)) continue;
    const resetMs = typeof b.resetsAt === "string" ? Date.parse(b.resetsAt) : NaN;
    const resetsAt = Number.isFinite(resetMs) && resetMs > 0 ? new Date(resetMs).toISOString() : null;
    limits.push(limit(b.kind, Math.round(b.percent), resetsAt, b.scope ?? "gemini"));
  }
  const provenance = source.provenance || options.provenance || "none";
  const unavailable = source.buckets.find((b) => b?.kind === "unavailable");
  const reason = source.reason || unavailable?.reason || options.reason;
  const exhausted = antigravityExhausted(source.buckets, options.now ?? Date.now());
  return {
    ...snapshot("antigravity", source.buckets, {
      source: source.source || options.source || "agy-usage",
      provenance,
      reason,
      asOf: source.asOf || options.asOf,
    }),
    provider: "antigravity",
    state: exhausted ? "exhausted" : limits.length ? "ok" : "unknown",
    limits,
    ...(typeof source.fetchedAt === "number" && { fetchedAt: source.fetchedAt }),
  };
}

// Codex's app-server sends `resetsAt` as Unix SECONDS. `new Date()` reads a
// bare number as milliseconds, so a same-day reset printed as 1970-01-21 —
// "Wed 21 Jan" beside Claude's same-day stamps. Strings are already
// instants and pass through; 1e11 separates the two unit scales until year 5138.
function toInstant(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return value ?? null;
  return new Date(value < 1e11 ? value * 1000 : value).toISOString();
}

// A window's length is its name: `primary`/`secondary` are payload slots, not
// windows, and never print. 5h is Claude's session, 7d its weekly.
const NAMED_WINDOWS = { 300: "session", 10080: "weekly" };

function windowLabel(mins) {
  if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) return null;
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function codexLimitBuckets(buckets) {
  const limits = [];
  for (const bucket of buckets || []) {
    if (!bucket || bucket.kind !== "rate-limit") continue;
    const id = bucket.limitId || "limit";
    const entries = ["primary", "secondary"].filter((name) => bucket[name] && typeof bucket[name] === "object")
      .map((name) => [name, bucket[name]]);
    if (!entries.length) entries.push(["", bucket]);
    for (const [, value] of entries) {
      const percent = value.usedPercent ?? value.used_percent ?? value.percent;
      if (typeof percent !== "number") continue;
      const mins = value.windowDurationMins ?? value.window_duration_mins;
      const named = NAMED_WINDOWS[mins];
      limits.push(limit(
        named || id,
        percent,
        toInstant(value.resetsAt ?? value.resets_at ?? null),
        id,
        named ? null : windowLabel(mins),
      ));
    }
  }
  return limits;
}

// The one home of the 100% rule. A rate-limit window at or over its cap means
// the provider cannot take work; the codex snapshot builder folds over the same
// `codexLimitBuckets` output rather than reading the payload a second time.
// Account-usage buckets are skipped by that reader, and deliberately: they are a
// measurement, not a limit.
export function codexExhausted(buckets) {
  return codexLimitBuckets(buckets).some((entry) => entry.percent >= 100);
}

// Codex account usage is deliberately retained in `buckets` but is not
// flattened into a quota bar. Rate-limit ids are the dispatch/headroom view;
// account summaries and daily buckets are account measurements, not leaf cost.
export function normalizeCodex(reading, options = {}) {
  const source = reading?.provider === "codex" && Array.isArray(reading.buckets) ? reading : { provider: "codex", buckets: [] };
  const limits = codexLimitBuckets(source.buckets);
  return {
    ...snapshot("codex", source.buckets, {
      source: source.source || options.source || "codex-app-server",
      provenance: source.provenance || options.provenance || "none",
      // A half-failed read's caveat must survive normalisation or the banner
      // never sees it — this is the whole point of marking the reading.
      reason: source.reason || options.reason,
      asOf: source.asOf || options.asOf,
    }),
    provider: "codex",
    state: codexExhausted(source.buckets) ? "exhausted" : limits.length ? "ok" : "unknown",
    limits,
    // The banner's age reads this or `lastSeen`; a cache-read codex snapshot has
    // no other stamp, and dropping it here would silence the age it exists for.
    ...(typeof source.fetchedAt === "number" && { fetchedAt: source.fetchedAt }),
  };
}

// A Codex reading costs an app-server process, so only the command whose job the
// fetch is (`swarm usage`) pays it, and the reading lands here. Everything else
// that wants to SHOW Codex figures — `quota`, and anything later — reads this
// file, which is why it can never stall on a process it does not need.
export function codexUsageFromCache(env = process.env) {
  const reading = cachedUsageReading("codex", { env });
  if (reading?.provider !== "codex" || !Array.isArray(reading.buckets)) return null;
  // THIS process did not fetch it, which the module already says: it never
  // returns `live` from disk. A failed half keeps its own reason.
  return reading;
}

export function writeCodexUsageCache(reading, env = process.env) {
  if (reading?.provider !== "codex" || !Array.isArray(reading.buckets)) return null;
  return writeUsageReading("codex", { fetchedAt: Date.now(), result: reading }, { env });
}

// Providers whose reading needs its own shape read. Anything absent here takes the
// generic path below, so a registry-only provider is normalized without a code change.
const PROVIDER_NORMALIZERS = {
  ollama: (reading) => normalizeOllama(reading),
  codex: (reading) => normalizeCodex(reading),
  cursor: (reading) => normalizeCursor(reading),
  antigravity: (reading) => normalizeAntigravity(reading),
  // Claude arrives in the canonical snapshot shape (claude-usage.mjs) and renders
  // under the `claude` label. Its windows
  // are already limit-shaped; the unavailable bucket carries no percent and drops.
  claude: (reading) => normalizeClaude(
    {
      limits: (reading.buckets || []).filter((b) => typeof b?.percent === "number"),
      exhausted: reading.exhausted,
    },
    {
      provenance: reading.provenance,
      asOf: reading.asOf,
      fetchedAt: Date.parse(reading.asOf),
      ...(reading.reason && { reason: reading.reason }),
      ...(reading.retryAfter != null && { retryAfter: reading.retryAfter }),
    },
  ),
};

export function normalizeProviderUsage(provider, reading) {
  if (!reading) return null;
  const own = PROVIDER_NORMALIZERS[provider];
  if (own) return own(reading);
  const limits = Array.isArray(reading.limits) ? reading.limits : (reading.buckets || [])
    .filter((bucket) => typeof bucket?.percent === "number" || typeof bucket?.usedPercent === "number")
    .map((bucket) => limit(bucket.kind || "usage", bucket.percent ?? bucket.usedPercent, bucket.resetsAt ?? bucket.resets_at, bucket.scope ?? null));
  return {
    ...snapshot(provider, reading.buckets || [], {
      source: reading.source || `${provider}-usage`,
      provenance: reading.provenance || "unknown",
      asOf: reading.asOf,
    }),
    provider,
    state: reading.state || (limits.some((entry) => entry.percent >= 100) ? "exhausted" : limits.length ? "ok" : "unknown"),
    limits,
  };
}

// Claude's cache is a TTL cache the CLI refills on demand, so an EXPIRED one
// is `unknown`, never bannered: the next `quota` call refreshes it unprompted
// and a warning here would be noise the reader can do nothing about. Ollama is
// the opposite — its credential is a browser cookie a human pastes in — which is
// why only ollama's readings carry provenance and the /!\ banner. That
// asymmetry is real; flattening it would either spam a warning Claude fixes
// silently, or bury one only the operator can fix.
// Single home for the quota-cache read — the legacy snapshot path, `quota` and
// the claude adapter's cache-only branch all come here. Returns `{ parsed, asOf }`
// for a fresh cache, null when absent, unreadable or past its TTL.
export function readClaudeCacheResult(cfg = {}, now = Date.now(), cachePath, env) {
  const reading = cachedUsageReading("claude", { cachePath, env, now: () => now, ttlMs: quotaTtlMs(cfg) });
  if (!reading?.limits?.length || reading.provenance === "stale") return null;
  return { parsed: reading, asOf: reading.fetchedAt };
}

function readClaudeCache(cfg, now, cachePath, env) {
  const fresh = readClaudeCacheResult(cfg, now, cachePath, env);
  if (!fresh) return none("claude");
  const reading = fresh.parsed;
  return normalizeClaude(reading, { source: "claude-oauth-cache", provenance: "cache", asOf: reading.fetchedAt });
}

// Every provider, in one array, cache-only. With a registry, Claude reads through
// its adapter like everyone else — the adapter's cache-only branch reads the same
// TTL file the old inline prepend did. Callers that can afford a fetch (the
// `quota` subcommand) fetch first and normalize the fresher reading themselves.
export async function readCachedUsage(cfg = {}, { env = process.env, now = Date.now(), cachePath, _ollama, _codex, providerRegistry } = {}) {
  if (providerRegistry) {
    const out = [];
    for (const adapter of providerRegistry.list()) {
      if (!adapter.enabled(cfg)) continue;
      const readUsage = adapter.capabilities.readUsage;
      if (!readUsage) continue;
      try {
        const reading = await readUsage({ config: cfg, env, now, usageOptIn: false, ...(cachePath && { cachePath }) });
        const normalized = normalizeProviderUsage(adapter.id, reading);
        if (normalized) out.push(normalized);
      } catch {
        // A standing hook must remain cache-only and best-effort. A provider
        // that cannot answer is represented only when its adapter can name it.
        out.push(normalizeProviderUsage(adapter.id, null) || none(adapter.id));
      }
    }
    return out;
  }
  const out = [readClaudeCache(cfg, now, cachePath, env)];
  const ollamaEnabled = cfg?.providers?.ollama?.cloud?.ollama?.enabled === true || cfg?.provider?.cloud?.ollama?.enabled === true;
  if (ollamaEnabled) {
    const { usageFromCache } = _ollama || (await import("./ollama-usage.mjs"));
    try {
      out.push(normalizeOllama(usageFromCache(cfg, env)));
    } catch {
      out.push(none("ollama"));
    }
  }
  const codexEnabled = cfg?.providers?.codex?.enabled === true || cfg?.codex?.enabled === true;
  if (codexEnabled && _codex?.readUsage) {
    try {
      out.push(normalizeCodex(await _codex.readUsage({ config: cfg, usageOptIn: false })));
    } catch {
      out.push(none("codex", { source: "codex-app-server" }));
    }
  }
  return out;
}

