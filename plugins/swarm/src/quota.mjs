// Anthropic subscription-quota awareness: classify "usage limit reached"
// failures (temporal, unlike transient rate limits), and preflight the OAuth
// usage endpoint with Claude Code's local credentials — free, predictive,
// strictly best-effort (any failure returns null; mid-run classification is
// the backstop).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { usageReading, patchUsageEnvelope, recordUsageError, quotaTtlMs } from "./usage-cache.mjs";

export const DEFAULT_QUOTA_PATTERNS = [
  "usage limit reached",
  "out of extra usage",
  "hit your limit",
  "limit will reset",
];

export const DEFAULT_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

// Provider-specific meter wordings, keyed by provider and cut to the part a later
// message is least likely to change: Ollama's "…usage limit, add extra usage:
// ollama.com/settings" and Codex's "You've hit your usage limit. Upgrade to Pro…".
// Deliberately NOT in `quotaPatterns`: that list is the operator's to narrow, and
// `config init` never adds to an already-set key.
// Cursor's are its error-kind names (FREE_/PRO_USER_USAGE_LIMIT) — no human-readable
// limit message has been captured yet, so revisit when a real one is.
const PROVIDER_QUOTA_PATTERNS = {
  ollama: ["usage limit, add extra usage"],
  codex: ["hit your usage limit"],
  cursor: ["free_user_usage_limit", "pro_user_usage_limit", "usage limit"],
};

// 429 as a whole number only: a token count like 14290, and a source location like
// `file.py:429:`, are not rate limits. The trailing colon is still allowed, so
// "HTTP 429: slow down" stays a rate limit; only a colon BEFORE 429 marks a
// source location — except when the 429 is the value after a status or code key,
// where that colon is the key's separator (`{"status":429}`, `status:429`) and
// the compact structured status is the throttle itself.
const RATE_LIMIT_RE = /rate.?limit|(?<![:\w])429(?![\w])|(?:status|code)"?\s*[:=]\s*429(?!\w)|too many requests/i;
// gRPC RESOURCE_EXHAUSTED is Cursor's HTTP 429; on another provider it can mean anything.
const PROVIDER_RATE_LIMIT_PATTERNS = {
  cursor: ["resource_exhausted"],
};

// Only the leaf's OWN provider's wordings count. The text classified is a whole
// transcript, so a leaf that merely quotes another provider's message — a review of
// this file, a fixture — would otherwise pre-fail every pending leaf on that provider.
export function matchQuota(text, { patterns = DEFAULT_QUOTA_PATTERNS, provider } = {}) {
  const t = String(text || "").toLowerCase();
  return [...patterns, ...(PROVIDER_QUOTA_PATTERNS[provider] || [])].some((p) => t.includes(p.toLowerCase()));
}

// Rate limits clear in seconds (retry first); same own-provider rule as matchQuota.
export function matchRateLimit(text, { provider } = {}) {
  const t = String(text || "");
  if (RATE_LIMIT_RE.test(t)) return true;
  const lower = t.toLowerCase();
  return (PROVIDER_RATE_LIMIT_PATTERNS[provider] || []).some((p) => lower.includes(p));
}

// The phrasings that introduce a reset time. One constant, so the anchored and the
// fallback regex below can never drift apart.
const RESET_LEAD = "(?:will reset|resets?|try again) at ";

// "…limit reached|1751210400" -> ISO; "…will reset at 3pm (X)." -> "3pm (X)";
// "…resets at <ts>" -> "<ts>"; "…try again at 9:58 PM." -> "9:58 PM"; otherwise null.
// The anchored pattern needs the phrase to end the line; a JSONL transcript follows it
// with `."}`, so the unanchored fallback is what reads a raw transcript. A quote ends
// the capture in both, or a message with no trailing period keeps the JSON tail.
export function parseQuotaReset(text) {
  const s = String(text || "");
  const epoch = s.match(/\|(\d{10})\b/);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  const human = s.match(new RegExp(`${RESET_LEAD}([^\\n."]+?)[.\\s]*(?:$|\\n)`, "i"))
    || s.match(new RegExp(`${RESET_LEAD}([^\\n."]+)`, "i"));
  if (human) return human[1].trim();
  return null;
}

// Endpoint response -> { limits, worst, exhausted, exhaustedScopes }. `limits[]`
// is the authoritative array (session/weekly/per-model-scoped, each with percent,
// severity, resets_at).
//
// A limit carrying a `scope.model` constrains THAT MODEL ONLY; an unscoped limit
// (session, weekly_all) is the account-wide truth. Conflating the two grounded
// every Claude leaf whenever one premium model's weekly bucket filled — while the
// account still had headroom and the dispatching session was itself running on a
// Claude model. So the account verdict reads unscoped limits, and each exhausted
// scope is reported separately for the caller to block just that model.
export function parseUsageLimits(json) {
  const limits = (json?.limits || []).map((l) => ({
    kind: l.kind,
    percent: l.percent ?? 0,
    severity: l.severity,
    resetsAt: l.resets_at ?? null,
    scope: l.scope?.model?.display_name ?? null,
  }));
  if (!limits.length) return null;
  const unscoped = limits.filter((l) => !l.scope);
  // No unscoped limit reported → fall back to the whole set rather than claim
  // infinite headroom.
  const worst = (unscoped.length ? unscoped : limits).reduce((a, b) => (b.percent > a.percent ? b : a));
  const exhaustedScopes = limits
    .filter((l) => l.scope && l.percent >= 100)
    .map((l) => ({ scope: l.scope, percent: l.percent, resetsAt: l.resetsAt }));
  return { limits, worst, exhausted: worst.percent >= 100, exhaustedScopes };
}

function readOAuthToken(credentialsPath) {
  try {
    return JSON.parse(readFileSync(credentialsPath, "utf8"))?.claudeAiOauth?.accessToken || null;
  } catch {
    return null;
  }
}

export async function fetchUsageLimits({ fetch, url = DEFAULT_USAGE_URL, credentialsPath, onRetryAfter, onFail }) {
  const token = readOAuthToken(credentialsPath);
  if (!token) { onFail?.("no OAuth token"); return null; }
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
    });
    if (!res.ok) {
      const secs = Number(res.headers?.get?.("retry-after"));
      if (secs > 0) onRetryAfter?.(secs * 1000);
      onFail?.(`HTTP ${res.status}`);
      return null;
    }
    return parseUsageLimits(await res.json());
  } catch (e) {
    onFail?.(e?.message || String(e));
    return null;
  }
}

// The last good reading, re-read at `nowMs`: a bucket whose reset has passed has
// refilled, so it reads 0% rather than its stale fill (which could ground dispatch).
function staleReading(reading, nowMs) {
  const limits = reading.limits.map((l) => ({
    kind: l.kind, severity: l.severity, resets_at: l.resetsAt,
    percent: l.resetsAt && Date.parse(l.resetsAt) <= nowMs ? 0 : l.percent,
    scope: l.scope ? { model: { display_name: l.scope } } : null,
  }));
  // `provenance` and `fetchedAt` are what the shared mark reads (staleAgeMark),
  // and `retryAfter` is how long the hold that caused this reading still runs.
  return { ...parseUsageLimits({ limits }), source: "stale", provenance: "stale",
    asOfMs: reading.fetchedAt, fetchedAt: reading.fetchedAt,
    ...(reading.reason && { reason: reading.reason }),
    ...(reading.retryAfter && { retryAfter: reading.retryAfter }) };
}

// Cached best-effort quota check. The 5-minute TTL file lives under the swarm
// home so repeated runs (and the `quota` subcommand) within it don't re-query.
// A refused fetch serves the last good reading (source "stale"), and a
// Retry-After is honoured — asking again sooner only extends the rate limit,
// which is why the hold lives in this closure rather than in the cache module.
export async function checkQuota({
  cfg = {},
  fetch,
  credentialsPath = join(homedir(), ".claude", ".credentials.json"),
  cachePath,
  now = () => Date.now(),
  force = false,
}) {
  const reading = await usageReading("claude", {
    cachePath,
    now,
    force,
    ttlMs: quotaTtlMs(cfg),
    fetchLive: async ({ cached }) => {
      if (cached?.retryAfter > now()) return null;
      let retryMs = 0, failure = null;
      const parsed = await fetchUsageLimits({
        fetch,
        url: cfg.quotaUsageUrl || DEFAULT_USAGE_URL,
        credentialsPath,
        onRetryAfter: (ms) => { retryMs = ms; },
        onFail: (reason) => { failure = reason; },
      });
      if (!parsed && retryMs) patchUsageEnvelope("claude", { retryAfter: now() + retryMs }, { cachePath });
      // Written down, or a stale reading has no cause anyone can see.
      if (!parsed && failure) recordUsageError("claude", failure, { cachePath, at: now() });
      return parsed;
    },
  });
  if (!reading) return null;
  // A reading with no windows says nothing the caller can render, so it reads as
  // no reading at all rather than as an empty one.
  if (reading.provenance === "stale") return reading.limits?.length ? staleReading(reading, now()) : null;
  return { ...reading, source: reading.provenance === "live" ? "endpoint" : "cache" };
}

// The `quota` subcommand's whole body, here rather than in the arg dispatcher so
// the reporting rules sit beside the fetch they report on. Anthropic is fetched
// (its credential renews itself); every cloud provider is read from cache,
// because its cookie — or, for Codex, an app-server process — needs a cost this
// command must not pay. All of them print through `usageLines`, the same path
// the standing-mode hook uses, so the two can never word a reading differently.
// Returns the exit code: Anthropic exhausted, and nothing else.
export async function printQuota({ cfg, out, cachePath, credentialsPath, fetchImpl = globalThis.fetch }) {
  const { providerConfig } = await import("./providers.mjs");
  const { normalizeAnthropic, normalizeOllama, normalizeCodex, codexUsageFromCache, usageLines, notableLines } =
    await import("./usage.mjs");

  const usages = [];
  let q = null;
  // A disabled Claude is neither fetched nor named, same as Ollama and Codex below.
  const { defaultProviderRegistry } = await import("./default-providers.mjs");
  if (defaultProviderRegistry().get("claude").enabled(cfg)) {
    q = await checkQuota({
      cfg,
      fetch: (...a) => fetchImpl(...a),
      cachePath,
      ...(credentialsPath && { credentialsPath }),
    });
    // A reading served through a hold is marked as such end to end, or the
    // figures below print bare and the reader treats a stale number as live.
    if (q) usages.push(normalizeAnthropic(q, q.source === "stale"
      ? { provenance: "stale", fetchedAt: q.asOfMs, reason: q.reason, retryAfter: q.retryAfter }
      : {}));
    else out("anthropic: unavailable (no Claude Code credentials, or the usage endpoint did not respond)");
  }

  const { usageFromCache, ollamaCloudConfig } = await import("./ollama-usage.mjs");
  if (ollamaCloudConfig(cfg).enabled === true) {
    const reading = usageFromCache(cfg);
    if (reading.state === "unknown") out("ollama: no reading yet — run `swarm ollama-usage --cookie '<value>'`");
    else usages.push(normalizeOllama(reading));
  }

  // Codex on the same terms as Ollama, and for a stronger reason: its reading
  // costs an app-server process, so the figure comes from the cache `swarm
  // usage` banked — this command never spawns one.
  if (providerConfig(cfg, "codex").enabled === true) {
    const cached = codexUsageFromCache();
    if (cached) usages.push(normalizeCodex(cached));
    else out("codex: no cached reading yet — run `swarm usage --provider codex`");
  }

  for (const line of usageLines(usages)) out(line);
  // Anthropic severity is its own vocabulary and has no cross-provider
  // equivalent, so it stays an Anthropic-only annotation — and, like the verdict
  // line, never rides on a stale reading.
  for (const l of q?.source === "stale" ? [] : q?.limits || []) {
    if (l.severity && l.severity !== "normal") out(`anthropic ${l.kind}: [${l.severity}]`);
  }
  for (const line of notableLines(usages)) out(line);
  // Exit code keeps its documented meaning: Anthropic exhausted — on a reading
  // anyone may act on. A held-over reading warns; it is not a verdict. A cloud
  // provider's state is reported, never conflated with it.
  return q?.exhausted && q.source !== "stale" ? 1 : 0;
}
