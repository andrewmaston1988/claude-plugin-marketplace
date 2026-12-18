// The dashboard's HTTP + SSE server. Read-only over the estate roots (`output/`
// plus the legacy `runs/`); every route segment is re-resolved under one of them.
import http from "node:http";
import https from "node:https";
import { Worker } from "node:worker_threads";
import { readFileSync, readdirSync, existsSync, watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectKeys } from "../runlog.mjs";
import { readRoots } from "../worktree.mjs";
import { refreshStaleRateCards } from "../rate-card.mjs";
import { modelRoster, refreshRoster } from "../roster.mjs";
import { iconPng, brandBytes, ICON_SIZES, MASKABLE_SIZES } from "./icon.mjs";
import { createWorkerEstate } from "./estate.mjs";
import { createLogger } from "./log.mjs";
import { logosScript } from "./logos.mjs";
import { cloudSuffixOf } from "../cost-settings.mjs";
import { PAGE, pageHtml } from "./page-assets.mjs";
import { manifestFor, stampBrandUrls } from "./brand-assets.mjs";
import { createPayloads, safeSegment } from "./payloads.mjs";
export { manifestFor, stampBrandUrls } from "./brand-assets.mjs";
export { safeSegment } from "./payloads.mjs";

// The three boot scripts served as-is; /logos.js is generated, so it stays a route.
const JS_ASSETS = {
  "/perf.js": fileURLToPath(new URL("./perf.js", import.meta.url)),
  "/desktop.js": fileURLToPath(new URL("./desktop.js", import.meta.url)),
  "/live.js": fileURLToPath(new URL("./live.js", import.meta.url)),
};
const FINISHED_PER_PROJECT = 10;
// A handle can silently stop delivering (server.mjs's own long-standing note on the
// old hub poll) — this just re-creates run.log watchers from the latest snapshot.
const WATCHER_RECOVERY_MS = 10_000;

function decodeSegments(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  const out = [];
  for (const p of parts) {
    let d;
    try { d = decodeURIComponent(p); } catch { return null; }
    if (!safeSegment(d)) return null;
    out.push(d);
  }
  return out;
}

export function createServer({ home, cfg, tls, now = Date.now, log = () => {}, _watch = fsWatch, _heartbeatMs = 5000, _debounceMs = 250, _pollMs, _projectKeys = projectKeys, _estate, _Worker = Worker, _setTimeout = setTimeout, _firstWaitMs = 5000, _readProviderUsage, _refreshPrices = refreshStaleRateCards, _modelRoster = modelRoster, _refreshRoster = refreshRoster }) {
  const dash = cfg.dashboard || {};
  // Shared by Cost, Performance and the per-run cost text.
  const cloudSuffix = cloudSuffixOf(cfg);
  const quietWarnMs = (cfg.quietWarnSecs ?? 60) * 1000;
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const pollMs = _pollMs ?? dash.livenessPollMs ?? 10_000;
  const finishedPerProject = dash.finishedPerProject ?? FINISHED_PER_PROJECT;
  const dlog = createLogger({ logDir: home }).log;

  const payloads = createPayloads({
    home,
    cfg,
    now,
    log,
    _projectKeys,
    _readProviderUsage,
    _refreshPrices,
    _modelRoster,
    _refreshRoster,
  });

  // Both roots, read as one estate; the roots that exist, newest spelling first.
  const runRoots = () => readRoots(home);
  const runDir = (project, name) => {
    const found = payloads.resolveRun(project, name);
    return typeof found === "string" ? found : null;
  };

  // Holds the latest snapshot for the server's lifetime — independent of whether any
  // SSE client is connected, since /api/runs needs it either way.
  const estate = _estate ?? createWorkerEstate({ home, pollMs, heartbeatMs, quietWarnMs, cloudSuffix, dlog, _Worker, _setTimeout, _firstWaitMs });
  let lastRows = [];
  estate.onSnapshot((s) => {
    lastRows = s.rows;
    if (started) refreshRunWatchers(s.rows);
    broadcast("runs", {});
  });

  // ── SSE hub ────────────────────────────────────────────────────────────────
  const clients = new Set();
  const runWatchers = new Map(); // dir -> watcher
  let rootWatchers = [];
  let heartbeat = null;
  let poll = null;
  // Hub liveness is its own flag, NOT a watcher handle: a handle stays non-null
  // after it stops delivering, so gating on it let a dead hub refuse every rebuild.
  let started = false;
  const pending = new Map(); // dir -> timer

  // A broken client must not throw through the loop and skip the rest (D5).
  const drop = (res) => { clients.delete(res); if (!clients.size) stopHub(); };
  const write1 = (res, s) => { try { res.write(s); } catch { drop(res); } };
  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) write1(res, frame);
  };
  const scheduleRun = (run) => {
    clearTimeout(pending.get(run.dir));
    pending.set(run.dir, setTimeout(() => {
      pending.delete(run.dir);
      broadcast("run", { project: run.project, name: run.name });
    }, _debounceMs));
  };
  const projectWatchers = new Map(); // project dir -> watcher (a new run dir appears here, not at the root)
  const onRootOrProject = () => { refreshProjectWatchers(); estate.refresh(); };
  const refreshProjectWatchers = () => {
    // fs.watch is not recursive: each root sees new PROJECT dirs, each project dir sees
    // new RUN dirs. Run.log watchers are driven by snapshot rows, not this scan.
    const projects = [];
    for (const root of runRoots()) try { for (const p of readdirSync(root)) projects.push(join(root, p)); } catch {}
    for (const [dir, w] of projectWatchers) if (!projects.includes(dir)) { try { w.close(); } catch {} projectWatchers.delete(dir); }
    for (const dir of projects) {
      if (projectWatchers.has(dir)) continue;
      try { projectWatchers.set(dir, _watch(dir, onRootOrProject)); } catch (e) { log(`watch ${dir}: ${e.message}`); }
    }
  };
  // Takes the active set from the snapshot's rows, never a fresh listRuns — the
  // estate worker already did that scan. `dir` is recomputed via runDir since
  // snapshot rows carry no absolute paths.
  const refreshRunWatchers = (rows) => {
    const active = new Map();
    for (const r of rows) {
      if (!r.active) continue;
      const dir = runDir(r.project, r.name);
      if (dir) active.set(dir, r);
    }
    for (const [dir, w] of runWatchers) if (!active.has(dir)) { try { w.close(); } catch {} runWatchers.delete(dir); }
    for (const [dir, run] of active) {
      if (runWatchers.has(dir)) continue;
      try {
        runWatchers.set(dir, _watch(join(dir, "run.log"), () => {
          estate.refresh();
          scheduleRun({ dir, project: run.project, name: run.name });
        }));
      } catch (e) { log(`watch ${dir}: ${e.message}`); }
    }
  };
  const startHub = () => {
    if (started) return;
    started = true;
    // One root watcher per existing results root: a new project dir can appear under either.
    for (const root of runRoots()) {
      try { rootWatchers.push(_watch(root, onRootOrProject)); } catch (e) { log(`watch ${root}: ${e.message}`); rootWatchers.push({ close() {} }); }
    }
    refreshProjectWatchers();
    refreshRunWatchers(lastRows);
    // `lastRows` is only set by a snapshot notification, which may not have fired yet
    // (the estate's own first build can predate this hub ever starting) — pull the
    // current snapshot directly too, so the first client is never missing a watcher.
    estate.current().then((s) => { lastRows = s.rows; if (started) refreshRunWatchers(s.rows); }).catch(() => {});
    heartbeat = setInterval(() => { for (const res of clients) write1(res, ": ping\n\n"); }, _heartbeatMs);
    // A handle can silently stop delivering; this just re-creates run.log watchers
    // from the latest snapshot. Data freshness is the worker's own poll now.
    poll = setInterval(() => refreshRunWatchers(lastRows), WATCHER_RECOVERY_MS);
  };
  const stopHub = () => {
    if (!started) return;
    started = false;
    for (const w of rootWatchers) { try { w.close(); } catch {} }
    rootWatchers = [];
    for (const w of runWatchers.values()) { try { w.close(); } catch {} }
    runWatchers.clear();
    for (const w of projectWatchers.values()) { try { w.close(); } catch {} }
    projectWatchers.clear();
    clearInterval(heartbeat);
    clearInterval(poll);
    poll = null;
    for (const t of pending.values()) clearTimeout(t);
    pending.clear();
  };

  // ── responses ─────────────────────────────────────────────────────────────
  const send = (res, status, body, type = "application/json; charset=utf-8") => {
    if (res.headersSent) { res.end(); return; }
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const notFound = (res) => send(res, 404, { error: "not found" });
  // A token in the URI names a credential, so an authorized asset response must stay
  // out of shared caches; an untokened one keeps the public caching it had.
  const sendAsset = (res, url, type, bytes) => {
    const tokened = Boolean(dash.token && url.searchParams.get("t"));
    res.writeHead(200, { "content-type": type, "cache-control": tokened ? "private, no-store" : "public, max-age=86400" });
    res.end(bytes);
  };

  const routes = {
    "/api/runs": async (res, url) => {
      const s = await estate.current();
      const expanded = new Set(url.searchParams.getAll("expand"));
      send(res, 200, payloads.runsPayload(s.rows, { finishedPerProject, expanded }));
    },
  };

  const perf = (res, url) => {
    const q = (k) => url.searchParams.get(k) || undefined;
    const r = payloads.perfPayload({ aspect: q("aspect"), model: q("model"), domain: q("domain") });
    send(res, r.status, r.body);
  };

  const handle = async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (tls && req.method === "GET" && url.pathname === "/swarm-ca.crt") return send(res, 200, tls.caCertPem, "application/x-x509-ca-cert");
    if (dash.token && url.searchParams.get("t") !== dash.token) return send(res, 401, { error: "token" });
    if (req.method !== "GET") return send(res, 405, { error: "GET only" });
    const p = url.pathname;

    if (p === "/") {
      if (!existsSync(PAGE)) return send(res, 500, "page.html missing", "text/plain");
      return send(res, 200, stampBrandUrls(pageHtml(), dash.token), "text/html; charset=utf-8");
    }
    if (p === "/manifest.webmanifest") return send(res, 200, manifestFor(dash.token), "application/manifest+json");
    // The display-sized mark the page's own chrome wears — 22px in the header, 32px in
    // the sidebar. The master is only for the contexts that use its resolution.
    if (p === "/swarm-32.png") return sendAsset(res, url, "image/png", brandBytes("swarm-32.png"));
    if (p === "/swarm-nav.svg") return sendAsset(res, url, "image/svg+xml", brandBytes("swarm-nav.svg"));
    if (p === "/swarm-textured.png") return sendAsset(res, url, "image/png", brandBytes("swarm-textured.png"));
    // The scalable mark, for browsers that take an SVG favicon; the PNG stays for the rest.
    if (p === "/favicon.svg") return sendAsset(res, url, "image/svg+xml", brandBytes("swarm.svg"));
    const icon = /^\/icon-(maskable-)?(\d+)\.png$/.exec(p);
    if (icon) {
      const maskable = Boolean(icon[1]);
      const size = Number(icon[2]);
      if (!(maskable ? MASKABLE_SIZES : ICON_SIZES).includes(size)) return notFound(res);
      return sendAsset(res, url, "image/png", iconPng(size, maskable));
    }
    if (p === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(": connected\n\n");
      clients.add(res);
      startHub();
      req.on("close", () => drop(res));
      res.on("error", () => drop(res));
      return;
    }
    const jsAsset = JS_ASSETS[p];
    if (jsAsset) {
      if (!existsSync(jsAsset)) return notFound(res);
      return send(res, 200, readFileSync(jsAsset, "utf8"), "text/javascript; charset=utf-8");
    }
    if (p === "/logos.js") return send(res, 200, logosScript(), "text/javascript; charset=utf-8");
    if (p === "/api/perf") return perf(res, url);
    if (p === "/api/cost") return send(res, 200, payloads.costPayload());
    if (p === "/api/usage") return send(res, 200, await payloads.usagePayload());
    if (routes[p]) return await routes[p](res, url);

    if (!p.startsWith("/api/runs/") || p.endsWith("/")) return notFound(res);
    const seg = decodeSegments(p.slice("/api/runs/".length));
    if (!seg || seg.length < 2) return notFound(res);
    const found = payloads.resolveRun(seg[0], seg[1]);
    if (found && typeof found !== "string") return send(res, 409, payloads.conflictPayload(found.conflict));
    if (!found) return notFound(res);
    const dir = found;

    if (seg.length === 2) {
      const run = payloads.runPayload(dir);
      return run ? send(res, 200, run) : notFound(res);
    }
    if (seg.length === 3 && seg[2] === "report") {
      const html = payloads.reportPayload(dir, seg[1]);
      return html == null ? notFound(res) : send(res, 200, html, "text/html; charset=utf-8");
    }
    if (seg.length === 3 && seg[2] === "digest") {
      const html = payloads.digestPayload(dir, seg[1]);
      return html == null ? notFound(res) : send(res, 200, html, "text/html; charset=utf-8");
    }
    if (seg.length === 4 && seg[2] === "leaves") {
      const leaf = payloads.leafPayload(dir, seg[3]);
      return leaf ? send(res, 200, leaf) : notFound(res);
    }
    return notFound(res);
  };

  const onReq = (req, res) => {
    handle(req, res).catch((e) => { log(`${req.url}: ${e.message}`); try { send(res, 500, { error: "internal" }); } catch {} });
  };
  const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, onReq) : http.createServer(onReq);
  server.on("close", () => { stopHub(); estate.close(); });
  // A handover retake re-listens on this server after `close` — re-arm the estate.
  server.on("listening", () => estate.reopen?.());
  return server;
}
