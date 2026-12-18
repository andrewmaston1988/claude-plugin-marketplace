#!/usr/bin/env node
// JSON-lines Stage 4 engine seam for the Rust `swarm serve` process.
// Zero `src/serve/*.mjs` imports — every dashboard view/estate/TLS path is native Rust.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { swarmHome, getConfig } from "../src/config.mjs";
import { costDeps } from "../src/run-cost.mjs";
import { readResult } from "../src/results.mjs";
import { resolveTaskId } from "../src/runlog.mjs";
import { conflictRemedy, readRoots, runRootsFor } from "../src/worktree.mjs";
import { unstartedRunSkeleton } from "../src/engine-lock.mjs";
import { DIGEST_ID } from "../src/digest.mjs";
import { readRows, hideDisabledRows, dedupe, aggregate, overall, scoresPath, PRIOR_WEIGHT } from "../src/scores.mjs";
import { costRowsFor, readSnapshots, usageHistoryPath, resolveBands } from "../src/cost.mjs";
import { costView } from "../src/cost-view.mjs";
import { rateCardStorePath, rateCards, refreshStaleRateCards } from "../src/rate-card.mjs";
import { modelRoster, refreshRoster } from "../src/roster.mjs";
import { defaultProviderRegistry } from "../src/default-providers.mjs";
import { enabledProviderIds, probeProvider, providerConfig } from "../src/providers.mjs";
import { cloudSuffixOf, seatCostProviders } from "../src/cost-settings.mjs";
import { mdToHtml } from "../src/md_to_html.mjs";
import { refreshRunMirror } from "../src/wsl/client.mjs";

const SEGMENT_RE = /^[A-Za-z0-9._\[\]~-]+$/;
const safeSegment = (s) => typeof s === "string" && SEGMENT_RE.test(s) && s !== "." && s !== "..";
const emit = (obj) => { process.stdout.write(JSON.stringify(obj) + "\n"); };

export function serializeCostDeps(home, suffix) {
  const { cards, meterRows } = costDeps(home, suffix);
  const serializedCards = {};
  for (const [provider, card] of Object.entries(cards || {})) {
    serializedCards[provider] = {
      prices: card?.prices || {},
      ...(card?.suffixRe instanceof RegExp ? { suffixReSource: card.suffixRe.source } : {}),
    };
  }
  return { cards: serializedCards, meterRows };
}

export const MODEL_HOST_METHODS = [
  "cost_deps",
  "resolve_run",
  "leaf",
  "report_payload",
  "digest_payload",
  "scores_rows",
  "aggregate",
  "overall",
  "cost_view",
  "usage_payload",
  "provider_probe",
  "refresh_run_mirror",
];

export function createModelDispatcher({
  home = process.env.SWARM_HOME || swarmHome(),
  cfg = process.env.NODE_TEST_CONTEXT && process.env.SWARM_SERVE_TEST_CFG
    ? JSON.parse(process.env.SWARM_SERVE_TEST_CFG)
    : getConfig(),
  now,
  log = (msg) => process.stderr.write(`${msg}\n`),
  _modelRoster = modelRoster,
  _refreshPrices = refreshStaleRateCards,
  _refreshRoster = refreshRoster,
  _readProviderUsage,
} = {}) {
  const cloudSuffix = cloudSuffixOf(cfg);
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const fixedNow = process.env.SWARM_SERVE_NOW_MS ? Number(process.env.SWARM_SERVE_NOW_MS) : null;
  const clock = now || (() => (fixedNow != null && Number.isFinite(fixedNow) ? fixedNow : Date.now()));
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
  const testRoster = inTest && process.env.SWARM_SERVE_TEST_ROSTER
    ? JSON.parse(process.env.SWARM_SERVE_TEST_ROSTER)
    : null;
  const testUsage = inTest && process.env.SWARM_SERVE_TEST_USAGE
    ? JSON.parse(process.env.SWARM_SERVE_TEST_USAGE)
    : null;

  const homeEnv = { ...process.env, SWARM_HOME: home };
  const scoresFile = scoresPath(homeEnv);
  const costFile = usageHistoryPath(homeEnv);
  const rateCardPath = rateCardStorePath(homeEnv);
  const rosterRegistry = defaultProviderRegistry();
  const enabledProviders = enabledProviderIds(cfg, rosterRegistry);

  let scoreCache = { mtimeMs: -1, rows: [] };
  let costCache = { mtimeMs: -1, snaps: [] };
  let priceRefreshInFlight = false;
  let rosterRefreshInFlight = false;

  const rosterRows = () => {
    if (testRoster) return testRoster;
    try {
      return _modelRoster({ env: homeEnv, config: cfg, registry: rosterRegistry }).models;
    } catch {
      return [];
    }
  };

  const scoreRows = () => {
    let mtimeMs = 0;
    try { mtimeMs = statSync(scoresFile).mtimeMs; } catch { mtimeMs = 0; }
    if (mtimeMs !== scoreCache.mtimeMs) {
      scoreCache = { mtimeMs, rows: hideDisabledRows(readRows(scoresFile), cfg, rosterRegistry, rosterRows()) };
    }
    return scoreCache.rows;
  };

  const costRoster = () => {
    const byProvider = {};
    for (const row of rosterRows()) {
      if (!row?.model) continue;
      (byProvider[row.provider || "ollama"] ||= []).push(row.model);
    }
    return byProvider;
  };

  const costRows = () => {
    let mtimeMs = 0;
    try { mtimeMs = statSync(costFile).mtimeMs; } catch { mtimeMs = 0; }
    if (mtimeMs !== costCache.mtimeMs) costCache = { mtimeMs, snaps: readSnapshots(costFile) };
    const roster = costRoster();
    const skipDefaultRefresh = inTest && _refreshRoster === refreshRoster && _refreshPrices === refreshStaleRateCards;
    if (!skipDefaultRefresh && !rosterRefreshInFlight) {
      rosterRefreshInFlight = true;
      Promise.resolve().then(() => _refreshRoster({ env: homeEnv, config: cfg, registry: rosterRegistry }))
        .catch(() => {})
        .finally(() => { rosterRefreshInFlight = false; });
    }
    if (!skipDefaultRefresh && !priceRefreshInFlight) {
      priceRefreshInFlight = true;
      Promise.resolve().then(() => _refreshPrices({ path: rateCardPath, rosterIds: roster, enabled: enabledProviders, out: log, err: log }))
        .catch(() => {})
        .finally(() => { priceRefreshInFlight = false; });
    }
    const cards = rateCards(rateCardPath);
    const providers = seatCostProviders(enabledProviders);
    return providers.flatMap((provider) => {
      let rows = costRowsFor(provider, { models: roster[provider] || [], snaps: costCache.snaps, cards });
      if (provider === "cursor") rows = rows.filter((row) => (roster.cursor || []).includes(row.model));
      return rows;
    });
  };

  const costOf = (rows, domain, at) => {
    const ollama = providerConfig(cfg, "ollama");
    return costView(rows, costRows(), {
      domain,
      ...(at !== undefined && { now: at }),
      bands: resolveBands(ollama?.cloud?.ollama?.costBands),
      valueMargin: ollama?.cloud?.ollama?.valueMargin,
      cloudSuffix,
      home,
    });
  };

  const underRunRoot = (dir) =>
    readRoots(home).some((root) => dir === resolve(root) || dir.startsWith(resolve(root) + sep));

  function resolveRun(project, name) {
    if (!safeSegment(project) || !safeSegment(name)) return null;
    const found = runRootsFor(home, project, name, { heartbeatMs, isSkeleton: unstartedRunSkeleton });
    if (!found) return null;
    if (typeof found !== "string") return Array.isArray(found.conflict) ? found : null;
    const dir = resolve(found);
    return existsSync(dir) && underRunRoot(dir) ? dir : null;
  }

  function authoredPrompt(dir, id) {
    let m;
    try { m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")); } catch { return null; }
    if (id === DIGEST_ID) return m?.digest?.instructions || null;
    return resolveTaskId(id, m?.tasks).def?.prompt || null;
  }

  function docPayload(dir, name, kind) {
    const html = join(dir, `${kind}.html`);
    if (existsSync(html)) return readFileSync(html, "utf8");
    const md = join(dir, `${kind}.md`);
    if (!existsSync(md)) return null;
    return mdToHtml(readFileSync(md, "utf8"), { title: `${name} · ${kind}`, kind });
  }

  let usageReaderPromise = null;
  const loadUsageReader = () => {
    if (!usageReaderPromise) {
      usageReaderPromise = import("./swarm.mjs")
        .then((m) => m.readProviderUsage)
        .catch((err) => {
          usageReaderPromise = null;
          throw err;
        });
    }
    return usageReaderPromise;
  };

  return async function dispatch(method, params = {}) {
    switch (method) {
      case "cost_deps":
        return serializeCostDeps(home, params.cloudSuffix || cloudSuffix);
      case "resolve_run": {
        const found = resolveRun(params.project, params.name);
        if (!found) return { kind: "missing" };
        if (typeof found === "string") return { kind: "dir", dir: found };
        return { kind: "conflict", body: { conflict: found.conflict, remedy: conflictRemedy(found.conflict) } };
      }
      case "leaf": {
        const dir = params.dir;
        const leafId = params.leafId;
        const file = resolve(dir, "results", `${leafId}.json`);
        if (!file.startsWith(resolve(dir) + sep)) return { found: false };
        if (!existsSync(file) || params.superseded) {
          const prompt = authoredPrompt(dir, leafId);
          return prompt ? { found: true, authored: true, prompt } : { found: false };
        }
        const r = readResult(dir, leafId);
        if (!r) return { found: false };
        const { id, provider, runner, model, ok, exit, durationMs, tokens, numTurns, prompt, output, outputJson, citations, worktree, cwd, coverage } = r;
        return {
          found: true,
          result: { id, provider, runner, model, ok, exit, durationMs, tokens, numTurns, prompt, output, outputJson, citations, worktree, cwd, coverage },
        };
      }
      case "report_payload": {
        const html = docPayload(params.dir, params.name, "report");
        return html == null ? { found: false } : { found: true, html };
      }
      case "digest_payload": {
        const html = docPayload(params.dir, params.name, "digest");
        return html == null ? { found: false } : { found: true, html };
      }
      case "scores_rows": {
        const rows = scoreRows();
        const live = dedupe(rows, { home });
        return { path: scoresFile, lines: rows.length, live, priorWeight: PRIOR_WEIGHT };
      }
      case "aggregate": {
        const rows = scoreRows();
        return aggregate(rows, {
          aspect: params.aspect ?? undefined,
          model: params.model ?? undefined,
          domain: params.domain ?? undefined,
          combineProviders: true,
          now: params.now ?? clock(),
          home,
        });
      }
      case "overall": {
        const rows = scoreRows();
        return overall(rows, {
          model: params.model ?? undefined,
          domain: params.domain ?? undefined,
          combineProviders: true,
          now: params.now ?? clock(),
          home,
        });
      }
      case "cost_view": {
        const rows = params.grading ? scoreRows() : [];
        return costOf(rows, params.domain ?? undefined, params.now ?? undefined);
      }
      case "usage_payload": {
        if (testUsage) return testUsage;
        if (_readProviderUsage) return await _readProviderUsage(cfg, { live: true });
        const readProviderUsage = await loadUsageReader();
        return await readProviderUsage(cfg, { live: true });
      }
      case "provider_probe": {
        const out = [];
        for (const id of enabledProviders) {
          out.push(await probeProvider(id, { config: cfg, registry: rosterRegistry, env: homeEnv }));
        }
        return out;
      }
      case "refresh_run_mirror": {
        if (inTest) return { error: null };
        try {
          const mirror = await refreshRunMirror();
          return { error: mirror?.error ?? null };
        } catch (e) {
          return { error: e?.message || String(e) };
        }
      }
      default:
        throw new Error(`unknown model-host method: ${method}`);
    }
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const dispatch = createModelDispatcher();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (e) {
      process.stderr.write(`bad request json: ${e.message}\n`);
      return;
    }
    const { id, method, params } = req;
    try {
      const result = await dispatch(method, params);
      emit({ id, ok: true, result });
    } catch (e) {
      emit({ id, ok: false, error: e?.message || String(e) });
    }
  });
  rl.on("close", () => { process.exit(0); });
  emit({ event: "ready" });
}
