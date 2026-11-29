// Cursor weekly-pool reader: two bounded POSTs to the grok.com dashboard API with the
// operator's cookie, parsed to a pool reading plus per-model tokens. Mirrors
// ollama-usage.mjs: cookie in its own file under the swarm home (never config.json),
// any failure is provenance "unknown" (never 0%), banked through usage-cache.
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { swarmHome } from "./config.mjs";
import { usageCachePath, usageReading, recordUsageError } from "./usage-cache.mjs";

const PROVIDER = "cursor";
const API_BASE = "https://grok.com/dashboard/api/dashboard";
const DEFAULT_TIMEOUT_MS = 5000;
const UA = "Mozilla/5.0";
export const RESAVE_HINT =
  "Re-save the grok.com cookie (with cursor-csrf-token) to the swarm cursor-cookie file.";

export const cursorCookiePath = (env = process.env) => join(swarmHome(env), "cursor-cookie.txt");

export function loadCursorCookie(cookieFile) {
  try {
    if (!cookieFile || !existsSync(cookieFile)) return null;
    return readFileSync(cookieFile, "utf8").trim() || null;
  } catch {
    return null;
  }
}

const num = (v) => (v == null || v === "" ? NaN : Number(v));

// billingCycleEnd is the reset; an epoch-ms string. Any missing field => null, so a
// changed shape reads unknown rather than a half-filled pool.
export function parseCurrentPeriod(json) {
  const pct = num(json?.planUsage?.totalPercentUsed);
  const start = num(json?.billingCycleStart);
  const end = num(json?.billingCycleEnd);
  if (![pct, start, end].every(Number.isFinite)) return null;
  return {
    percentUsed: pct,
    resetAt: new Date(end).toISOString(),
    cycleStart: new Date(start).toISOString(),
  };
}

// Seatable = the included models only: composer-2.5, cursor-grok-4.5-*/4.6-*, grok-4.7-*
// without a -fast or 500k suffix. Everything else with tokens is a non-seatable row, kept
// so the pool arithmetic still adds up.
export function isSeatableModel(id) {
  if (/-fast$|-fast-|500k/.test(id)) return false;
  return id === "composer-2.5" || /^cursor-grok-4\.[56](-|$)/.test(id) || /^grok-4\.7(-|$)/.test(id);
}

export function parseDailyUsage(json) {
  if (!Array.isArray(json?.series)) return null;
  const tokensByModel = {};
  const nonSeatable = [];
  for (const s of json.series) {
    const model = s?.dimensions?.model;
    const tokens = num(s?.totalTokens);
    if (typeof model !== "string" || !model || !Number.isFinite(tokens)) return null;
    tokensByModel[model] = (tokensByModel[model] ?? 0) + tokens;
    if (!isSeatableModel(model) && !nonSeatable.includes(model)) nonSeatable.push(model);
  }
  return { tokensByModel, nonSeatable };
}

const csrfOf = (cookie) => /(?:^|;\s*)cursor-csrf-token=([^;]+)/.exec(cookie)?.[1] ?? null;

export function saveCursorCookie(cookieFile, value) {
  const cookie = String(value ?? "").trim().replace(/^cookie:\s*/i, "").trim();
  if (!csrfOf(cookie)) throw new Error("Cookie must contain a non-empty cursor-csrf-token cookie.");
  mkdirSync(dirname(cookieFile), { recursive: true });
  const tmp = `${cookieFile}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, cookie + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, cookieFile);
  } finally {
    rmSync(tmp, { force: true });
  }
}

async function post(fetchFn, path, body, cookie, timeoutMs) {
  const controller = new AbortController();
  let timer;
  try {
    const res = await Promise.race([
      fetchFn(`${API_BASE}/${path}`, {
        method: "POST",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Cookie: cookie,
          "User-Agent": UA,
          Origin: "https://grok.com",
          Referer: "https://grok.com/dashboard/usage",
          "Content-Type": "application/json",
          "x-csrf-token": csrfOf(cookie),
        },
        body: JSON.stringify(body),
      }),
      new Promise((_, rej) => { timer = setTimeout(() => { controller.abort(); rej(new Error("timeout")); }, timeoutMs); }),
    ]);
    if (res.status !== 200) return { reason: res.status === 401 || res.status === 403 ? "expired-cookie" : `http-${res.status}` };
    let json;
    try { json = JSON.parse(await res.text()); } catch { return { reason: "non-json" }; }
    return { json };
  } catch {
    return { reason: controller.signal.aborted ? "timeout" : "network-error" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const unknown = (reason) => ({
  pool: { percentUsed: null, resetAt: null, provenance: "unknown" },
  tokensByModel: {},
  nonSeatable: [],
  error: `${reason}. ${RESAVE_HINT}`,
});

// Never throws. Success is provenance "live"; getCursorUsage re-labels cached/stale.
export async function readCursorUsage({ cookieFile, fetch: fetchFn = globalThis.fetch, now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const cookie = loadCursorCookie(cookieFile);
    if (!cookie) return unknown("no-cookie");
    if (!csrfOf(cookie)) return unknown("no-csrf-token");

    const period = await post(fetchFn, "get-current-period-usage", {}, cookie, timeoutMs);
    if (!period.json) return unknown(period.reason);
    const pool = parseCurrentPeriod(period.json);
    if (!pool) return unknown("unparseable-period");

    // RFC3339 strings: an epoch-ms startTime is a 400.
    const daily = await post(fetchFn, "v2/query-daily-usage", {
      scope: "user", startTime: pool.cycleStart, endTime: new Date(now()).toISOString(), groupBy: ["model"], filters: {},
    }, cookie, timeoutMs);
    if (!daily.json) return unknown(daily.reason);
    const models = parseDailyUsage(daily.json);
    if (!models) return unknown("unparseable-daily");

    return {
      pool: { percentUsed: pool.percentUsed, resetAt: pool.resetAt, provenance: "live" },
      ...models,
    };
  } catch {
    return unknown("unexpected-error");
  }
}

// Cached through usage-cache like Ollama: a failed live read serves the last reading as
// stale (with the failure noted); only a live 100% may block dispatch, decided by callers.
export async function getCursorUsage({ env = process.env, cookieFile = cursorCookiePath(env), fetch: fetchFn, now = Date.now, force = false, timeoutMs } = {}) {
  const cachePath = usageCachePath(PROVIDER, env);
  let failure = null;
  const reading = await usageReading(PROVIDER, {
    env, cachePath, now, force,
    fetchLive: async () => {
      const r = await readCursorUsage({ cookieFile, fetch: fetchFn, now, timeoutMs });
      if (r.pool.provenance === "unknown") {
        failure = r.error;
        recordUsageError(PROVIDER, r.error, { cachePath, at: now() });
        return null;
      }
      return r;
    },
  });
  if (!reading) return unknown(failure ?? "no-reading");
  const { provenance, result: _r, ...rest } = reading;
  const result = {
    pool: { ...rest.pool, provenance },
    tokensByModel: rest.tokensByModel ?? {},
    nonSeatable: rest.nonSeatable ?? [],
    ...(failure && { error: failure }),
  };
  if (provenance === "live") {
    const { recordCursorReading, usageHistoryPath } = await import("./cost.mjs");
    recordCursorReading(result, { now: now(), path: usageHistoryPath(env) });
  }
  return result;
}
