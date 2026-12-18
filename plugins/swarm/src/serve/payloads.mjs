// Temporary Stage 3a shared payload composition used by both the JS oracle
// (`server.mjs`) and the Node model host (`scripts/serve-model.mjs`).
// Deleted in Stage 3b once Rust composes every payload natively.
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { readRun, projectKeys, resultSuperseded, resolveTaskId } from "../runlog.mjs";
import { readResult } from "../results.mjs";
import { conflictRemedy, readRoots, runRootsFor } from "../worktree.mjs";
import { unstartedRunSkeleton } from "../engine-lock.mjs";
import { DIGEST_ID } from "../digest.mjs";
import { readRows, hideDisabledRows, dedupe, aggregate, overall, scoresPath, PRIOR_WEIGHT } from "../scores.mjs";
import { ASPECTS, UNIVERSAL } from "../aspects.mjs";
import { costRowsFor, readSnapshots, usageHistoryPath, resolveBands } from "../cost.mjs";
import { rateCardStorePath, rateCards, refreshStaleRateCards } from "../rate-card.mjs";
import { modelRoster, refreshRoster } from "../roster.mjs";
import { defaultProviderRegistry } from "../default-providers.mjs";
import { mdToHtml } from "../md_to_html.mjs";
import { coverage, reliability, leaders, rankCells } from "./perf-views.mjs";
import { costView } from "../cost-view.mjs";
import { projectGrouping } from "./grouping.mjs";
import { filterRuns } from "./estate.mjs";
import { enabledProviderIds, providerConfig } from "../providers.mjs";
import { costText, formatCost } from "../run-cost.mjs";
import { cloudSuffixOf, seatCostProviders } from "../cost-settings.mjs";

const SEGMENT_RE = /^[A-Za-z0-9._\[\]~-]+$/;

export function safeSegment(s) {
  return typeof s === "string" && SEGMENT_RE.test(s) && s !== "." && s !== "..";
}

export function createPayloads({
  home,
  cfg,
  now = Date.now,
  log = () => {},
  _projectKeys = projectKeys,
  _readProviderUsage,
  _refreshPrices = refreshStaleRateCards,
  _modelRoster = modelRoster,
  _refreshRoster = refreshRoster,
}) {
  const dash = cfg.dashboard || {};
  const cloudSuffix = cloudSuffixOf(cfg);
  const quietWarnMs = (cfg.quietWarnSecs ?? 60) * 1000;
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const grading = cfg.grading?.enabled === true;
  const money = cfg.display?.money === true;

  const runRoots = () => readRoots(home);
  const underRunRoot = (dir) =>
    runRoots().some((root) => dir === resolve(root) || dir.startsWith(resolve(root) + sep));

  const resolveRun = (project, name) => {
    if (!safeSegment(project) || !safeSegment(name)) return null;
    const found = runRootsFor(home, project, name, { heartbeatMs, isSkeleton: unstartedRunSkeleton });
    if (!found) return null;
    if (typeof found !== "string") return Array.isArray(found.conflict) ? found : null;
    const dir = resolve(found);
    return existsSync(dir) && underRunRoot(dir) ? dir : null;
  };

  const authoredPrompt = (dir, id) => {
    let m;
    try { m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")); } catch { return null; }
    if (id === DIGEST_ID) return m?.digest?.instructions || null;
    return resolveTaskId(id, m?.tasks).def?.prompt || null;
  };

  const scoresFile = scoresPath({ ...process.env, SWARM_HOME: home });
  let scoreCache = { mtimeMs: -1, rows: [] };
  const costFile = usageHistoryPath({ ...process.env, SWARM_HOME: home });
  const rateCardPath = rateCardStorePath({ ...process.env, SWARM_HOME: home });
  let priceRefreshInFlight = false;
  let costCache = { mtimeMs: -1, snaps: [] };
  const rosterEnv = { ...process.env, SWARM_HOME: home };
  const rosterRegistry = defaultProviderRegistry();
  const enabledProviders = enabledProviderIds(cfg, rosterRegistry);
  let rosterRefreshInFlight = false;

  const rosterRows = () => {
    try {
      return _modelRoster({ env: rosterEnv, config: cfg, registry: rosterRegistry }).models;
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
    if (!rosterRefreshInFlight) {
      rosterRefreshInFlight = true;
      Promise.resolve().then(() => _refreshRoster({ env: rosterEnv, config: cfg, registry: rosterRegistry }))
        .catch(() => {})
        .finally(() => { rosterRefreshInFlight = false; });
    }
    if (!priceRefreshInFlight) {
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
  const rankOf = (cells, model) => {
    const ranked = rankCells(cells, { cloudSuffix }).filter((c) => c.combined != null && !c.supersededBy);
    const i = ranked.findIndex((c) => c.model === model);
    return i < 0 ? null : { position: i + 1, of: ranked.length };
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

  function runsPayload(snapshotRows, { finishedPerProject, expanded }) {
    const { rows, finishedTotals } = filterRuns(snapshotRows, { finishedPerProject, expanded });
    const runs = rows.map(({ cost, ...row }) => ({ ...row, ...(cost && { costText: formatCost(cost, { money }) }) }));
    return {
      runs,
      finishedTotals,
      clockMs: dash.clockMs ?? 1000,
      uiPollMs: dash.uiPollMs ?? 5000,
      usagePollMs: dash.usagePollMs ?? 60000,
      statsPollMs: dash.statsPollMs ?? 300000,
      grading,
    };
  }

  function perfPayload({ aspect, model, domain } = {}) {
    if (aspect && !ASPECTS.includes(aspect)) {
      return { status: 400, body: { error: `unknown aspect ${aspect}`, aspects: ASPECTS } };
    }
    if (!grading) return { status: 200, body: { grading, path: scoresFile } };
    const rows = scoreRows();
    const live = dedupe(rows, { home });
    const domains = [...new Set(live.map((r) => r.domain).filter(Boolean))].sort();
    const at = now();
    const report = aggregate(rows, { aspect, model, domain, combineProviders: true, now: at, home });
    const cost = costOf(rows, domain, at);
    const overallCells = overall(rows, { model, domain, combineProviders: true, now: at, home }).cells;
    return {
      status: 200,
      body: {
        grading, path: scoresFile, lines: rows.length, rows: live.length, priorWeight: PRIOR_WEIGHT,
        aspects: ASPECTS, universals: UNIVERSAL, domains,
        filters: report.filters,
        overall: rankCells(overallCells, { cloudSuffix, view: cost }),
        ...(model ? { rank: rankOf(overall(rows, { domain, combineProviders: true, now: at, home }).cells, model) } : {}),
        report: report.aspects,
        views: {
          coverage: coverage(report),
          reliability: reliability(live),
          leaders: leaders(report, 3, { overallCells, cloudSuffix }),
          cost,
        },
      },
    };
  }

  function costPayload() {
    return { ...costOf(grading ? scoreRows() : []), grading };
  }

  async function usagePayload() {
    if (!_readProviderUsage) throw new Error("no _readProviderUsage seam wired");
    return await _readProviderUsage(cfg, { live: true });
  }

  function runPayload(dir) {
    const run = readRun(dir, { now: now(), quietWarnMs, heartbeatMs });
    if (!run) return null;
    const { groupOf, labelOf } = projectGrouping(_projectKeys(home));
    return {
      ...run,
      groupLabel: labelOf(groupOf(run.project)),
      costText: costText(run.tasks, { home, money, cloudSuffix }),
    };
  }

  function reportPayload(dir, name) {
    const html = join(dir, "report.html");
    if (existsSync(html)) return readFileSync(html, "utf8");
    const md = join(dir, "report.md");
    if (!existsSync(md)) return null;
    return mdToHtml(readFileSync(md, "utf8"), { title: `${name} · report`, kind: "report" });
  }

  function digestPayload(dir, name) {
    const html = join(dir, "digest.html");
    if (existsSync(html)) return readFileSync(html, "utf8");
    const md = join(dir, "digest.md");
    if (!existsSync(md)) return null;
    return mdToHtml(readFileSync(md, "utf8"), { title: `${name} · digest`, kind: "digest" });
  }

  function leafPayload(dir, leafId) {
    const file = resolve(dir, "results", `${leafId}.json`);
    if (!file.startsWith(dir + sep)) return null;
    const leafRow = readRun(dir, { now: now(), quietWarnMs, heartbeatMs })?.tasks.find((t) => t.id === leafId);
    const leafState = leafRow?.state;
    if (!existsSync(file) || resultSuperseded(leafState)) {
      const prompt = authoredPrompt(dir, leafId);
      return prompt ? { id: leafId, prompt, authored: true } : null;
    }
    const r = readResult(dir, leafId);
    if (!r) return null;
    const { id, provider, runner, model, ok, exit, durationMs, tokens, numTurns, prompt, output, outputJson, citations, worktree, cwd, coverage } = r;
    return {
      id, provider, runner, model, ok, exit, durationMs, tokens, numTurns, prompt, output, outputJson, citations, worktree, cwd, coverage,
      costText: leafRow ? costText([leafRow], { home, money, cloudSuffix }) : "",
    };
  }

  function conflictPayload(conflict) {
    return { conflict, remedy: conflictRemedy(conflict) };
  }

  return {
    resolveRun,
    conflictPayload,
    runsPayload,
    perfPayload,
    costPayload,
    usagePayload,
    runPayload,
    reportPayload,
    digestPayload,
    leafPayload,
  };
}
