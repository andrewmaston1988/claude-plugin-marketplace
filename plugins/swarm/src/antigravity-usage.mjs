// Native Antigravity quota reader: runs `agy usage --json` with a bounded timeout,
// extracts only the Gemini 5h/weekly pool (ignoring 3P buckets), and banks via usage-cache.
import { execFile } from "node:child_process";
import { providerUsageSnapshot } from "./contracts.mjs";
import { providerConfig } from "./providers.mjs";
import { antigravityExhausted } from "./usage.mjs";
import { resolveAntigravityExecutable } from "./antigravity.mjs";
import { cachedUsageReading, recordUsageError, usageReading } from "./usage-cache.mjs";

export { antigravityExhausted };

export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 10_000;

const GEMINI_BUCKET_KIND = {
  "gemini-5h": "session",
  "gemini-weekly": "weekly",
};

function nowMsOf(value) {
  const v = typeof value === "function" ? value() : value;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function normalizeResetTime(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  // Untouched buckets report Unix epoch zero ("1970-01-01T00:00:00Z"); treat as no reset.
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

/** Parse `agy usage --json` stdout/object into a canonical providerUsageSnapshot (Gemini pool only). */
export function parseAntigravityUsage(raw, { asOf = Date.now(), provenance = "live" } = {}) {
  const doc = typeof raw === "string" ? JSON.parse(raw) : raw;
  const groups = doc?.command?.data?.groups;
  if (!Array.isArray(groups)) {
    throw new Error("Antigravity usage JSON is missing command.data.groups");
  }
  const at = nowMsOf(asOf);
  const buckets = [];
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const b of group.buckets) {
      const kind = GEMINI_BUCKET_KIND[b?.id];
      if (!kind) continue;
      const frac = b.remaining_fraction;
      if (typeof frac !== "number" || !Number.isFinite(frac)) {
        throw new Error(`Antigravity usage bucket '${b.id}' has invalid remaining_fraction`);
      }
      const clamped = Math.max(0, Math.min(1, frac));
      buckets.push({
        id: b.id,
        kind,
        percent: Math.round((1 - clamped) * 100),
        remainingFraction: frac,
        resetsAt: normalizeResetTime(b.reset_time),
        scope: "gemini",
      });
    }
  }
  if (!buckets.length) {
    throw new Error("Antigravity usage output contained no Gemini quota buckets");
  }
  return providerUsageSnapshot({
    provider: "antigravity",
    buckets,
    source: "agy-usage",
    provenance,
    exhausted: antigravityExhausted(buckets, at),
    asOf: new Date(at).toISOString(),
  });
}

function runUsageCli(exe, env, timeoutMs) {
  return new Promise((resolveRun) => {
    execFile(
      exe,
      ["usage", "--json"],
      { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const timedOut = Boolean(error?.killed && (error.signal === "SIGTERM" || error.code === "ETIMEDOUT"));
        resolveRun({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut,
          errorMessage: error ? error.message : null,
        });
      },
    );
  });
}

function failedSnapshot(reason, asOf) {
  return providerUsageSnapshot({
    provider: "antigravity",
    buckets: [{ kind: "unavailable", reason }],
    source: "agy-usage",
    provenance: "none",
    reason,
    asOf: new Date(nowMsOf(asOf)).toISOString(),
  });
}

/** Run `agy usage --json` once. Never throws; returns provenance "none" with reason on failure. */
export async function readAntigravityUsage(config = {}, options = {}) {
  const at = nowMsOf(options.now);
  const cfg = providerConfig(config, "antigravity");
  const timeoutMs = options.timeoutMs ?? ANTIGRAVITY_USAGE_TIMEOUT_MS;
  let exe;
  try {
    exe = options.executable || resolveAntigravityExecutable({
      path: cfg.path,
      localAppData: options.localAppData ?? (options.env || process.env).LOCALAPPDATA,
      platform: options.platform,
      fs: options.fs,
      _spawnSync: options._spawnSync,
      _env: options.env || process.env,
    });
  } catch (error) {
    return failedSnapshot(error?.message || String(error), at);
  }
  try {
    const run = options.run || runUsageCli;
    const out = await run(exe, { ...(options.env || process.env), ...(cfg.env || {}) }, timeoutMs);
    if (out.timedOut) return failedSnapshot(`agy usage timed out after ${timeoutMs}ms`, at);
    if (out.code !== 0) {
      const head = String(out.stderr || out.errorMessage || "").trim().split(/\r?\n/)[0] || "";
      return failedSnapshot(`agy usage failed (exit ${out.code})${head ? `: ${head}` : ""}`, at);
    }
    return parseAntigravityUsage(out.stdout, { asOf: at, provenance: "live" });
  } catch (error) {
    return failedSnapshot(error?.message || String(error), at);
  }
}

function withFreshExhausted(reading, now) {
  if (!reading || reading.provenance === "none" || !Array.isArray(reading.buckets)) return reading;
  return { ...reading, exhausted: antigravityExhausted(reading.buckets, now) };
}

/** Cache-backed usage reader. Cache-only callers (`usageOptIn !== true`) never spawn `agy`. */
export async function readAntigravityUsageThroughCache(options = {}, context = {}) {
  const now = nowMsOf(context.now);
  if (context.usageOptIn !== true) {
    return withFreshExhausted(
      cachedUsageReading("antigravity", { env: context.env, cachePath: context.cachePath, now: () => now }),
      now,
    );
  }
  let failed = null;
  const fetchLive = async () => {
    const result = await readAntigravityUsage(context.config || {}, { ...options, ...context, now: () => now });
    if (result?.provenance !== "none") return result;
    failed = result;
    recordUsageError(
      "antigravity",
      result.reason ?? result.buckets?.[0]?.reason ?? "antigravity usage read failed",
      { env: context.env, cachePath: context.cachePath, at: now },
    );
    return null;
  };
  const reading = await usageReading("antigravity", {
    env: context.env,
    cachePath: context.cachePath,
    now: () => now,
    force: context.force === true,
    fetchLive,
  });
  return withFreshExhausted(reading ?? failed, now);
}
