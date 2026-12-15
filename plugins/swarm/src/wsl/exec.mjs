// Request handling for the WSL swarm service: clones and snapshots the requester's repos, runs
// the engine inside the distro against them, and streams its output and branch locations.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { loadConfig, swarmHome, wslSettings } from "../config.mjs";
import { getFlag } from "../flags.mjs";
import { consumeToken, confirmLine, issueToken, validationKey } from "../validated.mjs";
import { isPathRef, resolveRef } from "../registry.mjs";
import { pruneRefusal } from "../prune.mjs";
import { stopPath } from "../results.mjs";
import { isUnderRoot } from "../roots.mjs";
import { runScopeKey } from "../worktree.mjs";
import { lockRefusal } from "../engine-lock.mjs";
import { deriveConfig, writeDerivedConfig } from "./derived-config.mjs";
import { hostId, winToWsl } from "./paths.mjs";
import { outboundRunPayload } from "./service.mjs";
import { createPathTranslator, resolveRequester, stageManifest } from "./translate.mjs";
import { PLUGIN_COPY_ROOT, PLUGIN_DIR, syncPluginCopy } from "./plugin-copy.mjs";
import { runWorker } from "./worker-handoff.mjs";
import { readWslRecord, writeWslRecord } from "../wsl-record.mjs";
import { FORWARDED } from "./route.mjs";
import { EXIT_CLEAN, EXIT_FAILED } from "../wait.mjs";
import { cloneIdentity, runGit } from "./repos.mjs";
import { serviceRunDir, serviceRunsRoot } from "./run-dirs.mjs";
import { NoRunRecordError, SERVICE_DIR, allowedRoots, checkRecordedPaths, dropSnapshots, isExt4Path, isInPlace, preparePathMap, recordedPathMap, retireSnapshots } from "./request-repos.mjs";

const RESULTS_DIR_LINE = /^resultsDir: (.+)$/;
const WATCH_LINE = /^(watch:\s+node )(.+?) status (.+) --watch$/;

const STOP_REWRITE_MS = 2000;

// A detached engine re-reads its config at any point in its run, so only a config untouched for longer
// than any run lasts is swept. Each write renames over the file, which renews a reused config's age.
export const DERIVED_CONFIG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DERIVED_CONFIG = /^config-[0-9a-f]{16}.json$/;

// A config's file is named by its content, so concurrent requests with different configs never share
// one and identical configs share one. It can carry the dashboard token, so stale ones are swept.
function writeDerivedConfigByContent(cfg) {
  const dir = join(homedir(), SERVICE_DIR);
  const hash = createHash("sha256").update(JSON.stringify(cfg)).digest("hex").slice(0, 16);
  const path = join(dir, `config-${hash}.json`);
  const staged = writeDerivedConfig(cfg, `${path}.${randomUUID().slice(0, 8)}.tmp`);
  renameSync(staged, path);
  sweepDerivedConfigs(dir, Date.now() - DERIVED_CONFIG_RETENTION_MS);
  return path;
}

function sweepDerivedConfigs(dir, cutoff) {
  for (const name of readdirSync(dir)) {
    if (!DERIVED_CONFIG.test(name)) continue;
    const file = join(dir, name);
    try {
      if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
    } catch {
      // Another request swept or rewrote it first.
    }
  }
}

// Whether an engine stderr line says the claim on the run dir is held by a live engine: matches the
// engine's own refusal wording for each verb it claims under, built from `lockRefusal` so the two cannot drift.
const LIVE_ENGINE_REFUSAL = (() => {
  const [DIR, PID] = ["\u0001dir\u0001", "\u0001pid\u0001"];
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const shape = (verb, pid) => escape(lockRefusal(DIR, pid, verb)).replaceAll(escape(DIR), ".+").replaceAll(escape(PID), "\\d+(?: on [^)]+)?");
  return new RegExp(["asking", "re-running"].flatMap((verb) => [shape(verb, PID), shape(verb, null)]).join("|"));
})();
function refusedForLiveEngine(line) {
  return LIVE_ENGINE_REFUSAL.test(line);
}

// Splits a child's output stream into lines, delivering a trailing partial line on close.
function lineSplitter(onLine) {
  let pending = "";
  return {
    push(chunk) {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) onLine(line);
    },
    end() {
      if (pending) onLine(pending);
      pending = "";
    },
  };
}

// Runs the engine and resolves with its exit code; a child that cannot start is exit 1.
export function spawnEngine({ file, args, cwd, env }, onLine) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = lineSplitter((line) => onLine("out", line));
    const err = lineSplitter((line) => onLine("err", line));
    child.stdout.setEncoding("utf8").on("data", (c) => out.push(c));
    child.stderr.setEncoding("utf8").on("data", (c) => err.push(c));
    child.once("error", (e) => {
      onLine("err", `swarm: could not start the engine in ${cwd}: ${e.message}`);
      resolve(1);
    });
    child.once("close", (code) => {
      out.end();
      err.end();
      resolve(code ?? 1);
    });
  });
}

// The index of the one argument of `cmd` that names a path, or -1: the manifest of validate <manifest | name>
// and run <manifest | name> when it is a path rather than a registry name, the run directory of
// ask <dir> <task> <question> and prune <dir>. Other arguments can carry paths inside text or JSON.
function pathArgIndex(cmd, argv) {
  if (!["validate", "run", "ask", "prune", "wait"].includes(cmd)) return -1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--args" || argv[i] === "--model" || argv[i] === "--timeout") i++;
    else if (!argv[i].startsWith("--")) return cmd === "ask" || cmd === "prune" || cmd === "wait" || isPathRef(argv[i]) ? i : -1;
  }
  return -1;
}

// The branch locations a settled run's work lives at, for the requester to fetch.
function emitTransfers({ emit, rec, resultsDir, cfg, git, inPlace }) {
  const runPrefix = `${cfg.worktreeBranchPrefix || "swarm/"}${runScopeKey(resultsDir)}/`;
  const pathMap = Array.isArray(rec.pathMap) ? rec.pathMap : [];
  const clones = new Map(pathMap.filter((entry) => !isInPlace(entry)).map((entry) => [entry.physical, entry]));
  for (const { physical, logical } of clones.values()) {
    const requester = cloneIdentity(physical, git) ?? logical;
    emit({ git: { name: basename(physical), logical: requester, prefix: runPrefix } });
  }
}

// A run or ask records its final host and requester spelling, then announces its transfers. A wait
// must stay read-only: a concurrent run can retire and republish the record while it polls.
function recordAndEmitTransfers({ emit, rec, resultsDir, paths, cfg, git, inPlace }) {
  rec.host = hostId();
  rec.requester = paths.outboundPath(resultsDir);
  writeWslRecord(resultsDir, rec);
  emitTransfers({ emit, rec, resultsDir, cfg, git, inPlace });
}

function engineConfig(cfg, entries, paths) {
  const engineCfg = deriveConfig(cfg, paths.sourcePath);
  const translateRoots = (roots) => roots && [...new Set(roots.flatMap((root) => [
    paths.sourcePath(root),
    ...entries.filter((entry) => isUnderRoot(entry.logical, root)).flatMap(({ physical, snapshot }) =>
      snapshot ? [physical, snapshot] : [physical]),
  ]))];
  engineCfg.allowedRoots = translateRoots(engineCfg.allowedRoots);
  for (const provider of Object.values(engineCfg.providers ?? {})) {
    provider.allowedRoots = translateRoots(provider.allowedRoots);
  }
  engineCfg.treeRoot = paths.sourcePath(engineCfg.treeRoot);
  return engineCfg;
}

// Landing bases a requester named for a prune: only a commit one of the run's own clones holds is
// passed on. The client pushes the requester's default-branch tips first; anything else is no proof
// and is dropped, so an unheld sha can never make a branch read landed.
function heldBases(bases, entries, git) {
  if (!Array.isArray(bases)) return [];
  const wanted = [...new Set(bases.filter((sha) => typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha)))];
  return wanted.filter((sha) => entries.some((entry) => git(["cat-file", "-e", `${sha}^{commit}`], { cwd: entry.physical }).status === 0));
}

function withNodeFirst(env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return { ...env, [key]: [dirname(process.execPath), env[key]].filter(Boolean).join(delimiter) };
}

// Records a run's path map and snapshots as soon as the engine names its results directory, so a service
// killed mid-run leaves its snapshots on record. Returns `{ previous }`, the record it replaced (null when there
// was none), or null when nothing was written.
function recordRunStart(resultsDir, entries, paths, say) {
  if (!resultsDir) return null;
  try {
    const previous = readWslRecord(resultsDir);
    const older = (previous?.pathMap ?? []).filter((entry) => entry.snapshot && !entries.some((e) => e.snapshot === entry.snapshot));
    writeWslRecord(resultsDir, { ...previous, host: hostId(), requester: paths.outboundPath(resultsDir), pathMap: [...entries, ...older] });
    return { previous };
  } catch (e) {
    say("err", `swarm: could not record the run in ${resultsDir}: ${e.message}`);
    return null;
  }
}

/**
 * Serves one exec request and returns the engine's exit code; `emit({ s, line })` streams each output line.
 * A worker can delegate to the synced copy; `stopped()` true before the engine spawns drops the run.
 */
export async function handleExec(req, { emit, spawnEngine: engine = spawnEngine, git = runGit, toLocal = winToWsl, inPlace = isExt4Path, stopped = () => false, onEngineLine = () => {}, delegate } = {}) {
  let paths;
  const say = (s, line) => {
    const result = RESULTS_DIR_LINE.exec(line);
    const watch = WATCH_LINE.exec(line);
    if (result && paths) line = "resultsDir: " + paths.outboundPath(result[1]);
    else if (watch && paths) line = watch[1] + paths.outboundPath(watch[2]) + " status " + paths.outboundPath(watch[3]) + " --watch";
    else line = outboundRunPayload(line, paths);
    emit({ s, line });
  };
  const { cmd, argv, sessionId } = req;
  if (!FORWARDED.has(cmd)) {
    say("err", `swarm: the service does not run '${cmd}'`);
    return 1;
  }
  let created = [];
  let staged;
  try {
    const home = swarmHome();
    const configPath = join(home, "config.json");
    const cfg = loadConfig(configPath);
    const settings = wslSettings(cfg);
    if (!settings) {
      say("err", `swarm: ${configPath} has no wsl block — add "wsl": {"distro": "<name>"} to ~/.swarm/config.json`);
      return 1;
    }

    const source = createPathTranslator([], { toLocal, distro: settings.distro });
    paths = source;
    source.inboundPath(req.cwd);
    const pluginSrc = source.sourcePath(req.pluginRoot);
    const pluginsDir = join(dirname(home), ".claude", "plugins");
    const trusted = [pluginsDir, ...allowedRoots(cfg)];
    if (![pluginSrc, req.pluginRoot].some((path) => trusted.some((root) => isUnderRoot(path, root)))) {
      say("err", `swarm: plugin root ${req.pluginRoot} is not under ${pluginsDir} or any allowedRoots entry — the service runs plugin code only from those places`);
      return 1;
    }
    const copy = syncPluginCopy(pluginSrc, req.version, PLUGIN_COPY_ROOT);
    if (delegate && process.env.SWARM_WORKER_HANDOFF !== "1" && resolve(copy) !== PLUGIN_DIR) {
      return await delegate(copy);
    }

    let entries;
    let rec = null;
    let resultsDir = null;
    let requested = null;
    const pathAt = pathArgIndex(cmd, argv);
    if (cmd === "ask" || cmd === "prune" || cmd === "wait") {
      if (pathAt === -1) {
        say("err", `swarm: ${cmd} needs a results directory`);
        return 1;
      }
      requested = resolveRequester(req.cwd, argv[pathAt]);
      resultsDir = serviceRunDir(requested, serviceRunsRoot());
      // Refused before the clones are synced, so a live run's clones and record are left alone.
      const refusal = cmd === "prune" ? pruneRefusal(resultsDir, cfg) : null;
      if (refusal) {
        say("err", refusal);
        return 1;
      }
      if (cmd === "wait") {
        // A wait may follow a run whose record was never written; its transfers are then simply none.
        // A record that is there is requester-placeable, so its clone paths pass the checks ask and
        // prune apply; its snapshot may already be pruned and is not needed to fetch the branches.
        entries = [];
        if (readWslRecord(resultsDir) !== null) {
          ({ rec, entries } = recordedPathMap(resultsDir, cmd, { settings, cfg, git, inPlace, transferOnly: true }));
        }
      } else {
        ({ rec, entries } = recordedPathMap(resultsDir, cmd, { settings, cfg, git, inPlace }));
      }
    } else if (cmd === "run") {
      entries = preparePathMap(req, { settings, cfg, git, inPlace });
      created = entries;
    } else {
      entries = [];
    }

    paths = createPathTranslator(entries, { toLocal, distro: settings.distro });
    // A wait runs against the clone, not a snapshot a concurrent prune may have removed.
    const cwd = paths.inboundPath(req.cwd, { snapshot: cmd !== "wait" });
    const translatedArgv = [...argv];
    const argsAt = cmd === "run" || cmd === "validate" ? argv.indexOf("--args") : -1;
    let args;
    let translatedArgs;
    let manifests;
    if (argsAt !== -1) {
      try {
        args = JSON.parse(argv[argsAt + 1]);
        translatedArgs = paths.inbound(args);
        translatedArgv[argsAt + 1] = JSON.stringify(translatedArgs);
      } catch {
        // Let the engine report its normal argument validation error.
      }
    }

    if (cmd === "run") {
      const registry = pathAt === -1 && argv[0] && !argv[0].startsWith("--");
      if (pathAt >= 0 || registry) {
        const ref = registry ? resolveRef(argv[0], cwd) : { path: resolveRequester(req.cwd, argv[pathAt]) };
        const dir = join(homedir(), SERVICE_DIR);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        staged = mkdtempSync(join(dir, "manifest-"));
        manifests = stageManifest({
          manifestPath: ref.path, cwd: req.cwd, fromRegistry: registry, entries, args, paths, dir: staged,
        });
        translatedArgv[registry ? 0 : pathAt] = manifests.destination;
      }
    } else if (resultsDir) {
      translatedArgv[pathAt] = resultsDir;
      // A wait must not store the spelling it was handed: the client's fallback sends a /mnt path,
      // and the record's requester is the Windows mirror destination.
      if (cmd !== "wait") paths.rememberPath(requested, resultsDir);
      if (cmd === "ask") {
        const positional = [];
        for (let i = 0; i < argv.length; i++) {
          if (argv[i] === "--model") i++;
          else positional.push(i);
        }
        const questionAt = positional[2];
        if (questionAt !== undefined) translatedArgv[questionAt] = paths.inbound(argv[questionAt]);
      }
    }

    const derivedPath = writeDerivedConfigByContent(engineConfig(cfg, entries, paths));
    const env = withNodeFirst({
      ...process.env,
      SWARM_HOME: home,
      SWARM_CONFIG: derivedPath,
      SWARM_LEAF_PLUGIN_DIR: copy,
    });
    delete env.SWARM_PATH_MAP;
    delete env.SWARM_LANDED_BASES;
    if (cmd === "prune") {
      const bases = heldBases(req.bases, entries, git);
      if (bases.length) env.SWARM_LANDED_BASES = JSON.stringify(bases);
    }
    if (sessionId) env.CLAUDE_CODE_SESSION_ID = sessionId;
    else delete env.CLAUDE_CODE_SESSION_ID;

    // Preparation is synchronous, so a SIGTERM that came during it reaches its listener only in the poll phase
    // that lies between two turns of the event loop.
    if (cmd === "run") {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (cmd === "run" && stopped()) {
      dropSnapshots(created, () => {});
      say("err", "swarm: the client left before the run started");
      return 1;
    }

    // Staged bytes would mint a different key than the requester's; the engine writes
    // under SWARM_CONFIRM_KEY, and a confirm is consumed here against the original files.
    delete env.SWARM_CONFIRM_KEY;
    delete env.SWARM_CONFIRMED;
    // A preview prints `resultsDir:` too, but dispatches nothing — no run start to record.
    const confirming = argv.includes("--confirm");
    if (cmd === "run" && manifests) {
      const key = validationKey(manifests.original.manifestFiles, args ?? null);
      if (!argv.includes("--confirm")) env.SWARM_CONFIRM_KEY = key;
      else if (!consumeToken(key, getFlag("confirm", argv))) {
        dropSnapshots(created, () => {});
        emit({ s: "out", line: confirmLine(argv[pathAt < 0 ? 0 : pathAt], args, issueToken(key)) });
        return 1;
      } else env.SWARM_CONFIRMED = "1";
    }

    // Only these two facts about the engine's output are read once it exits, so no line is kept.
    let engineResultsDir = null;
    let liveEngineRefused = false;
    const resolved = [];
    let collectingResolved = false;
    let started = null;
    const code = await engine(
      { file: process.execPath, args: [join(copy, "scripts", "swarm.mjs"), cmd, ...translatedArgv], cwd, env },
      (s, line) => {
        onEngineLine(s, line);
        if (s === "out") {
          const dir = RESULTS_DIR_LINE.exec(line)?.[1];
          engineResultsDir ??= dir ?? null;
          if (cmd === "run" && confirming && started === null) started = recordRunStart(dir, entries, paths, say);
        } else if (refusedForLiveEngine(line)) liveEngineRefused = true;
        if (s === "out" && cmd === "run" && argv.includes("--resolved")) {
          if (collectingResolved) { resolved.push(line); return; }
          if (line === "resolved manifest:") collectingResolved = true;
        }
        say(s, line);
      }
    );
    if (collectingResolved) {
      const payload = outboundRunPayload(JSON.parse(resolved.join("\n")), paths);
      for (const line of JSON.stringify(payload, null, 2).split("\n")) emit({ s: "out", line });
    }
    if ((cmd === "ask" || cmd === "run") && code !== 0 && liveEngineRefused) {
      dropSnapshots(created, () => {});
      return code;
    }

    if (cmd === "run") {
      resultsDir = engineResultsDir;
      if (resultsDir === null) {
        dropSnapshots(created, () => {});
        return code;
      }
      // The finished run's trees now reference these snapshots: a failure below must not drop them.
      created = [];
      const previous = started ? started.previous : readWslRecord(resultsDir);
      rec = { ...previous, pathMap: entries };
      const stale = (previous?.pathMap ?? []).filter((e) => !entries.some((n) => n.snapshot === e.snapshot));
      const trusted = stale.filter((e) => {
        try {
          checkRecordedPaths([e], { settings, inPlace });
          return true;
        } catch (err) {
          say("err", `${err.message}; its snapshot is left in place`);
          return false;
        }
      });
      retireSnapshots(resultsDir, entries, trusted, (e) => say("err", `swarm: ${e.message}`));
    }
    if (cmd === "run" || cmd === "ask") {
      recordAndEmitTransfers({ emit, rec, resultsDir, paths, cfg, git, inPlace });
    } else if (cmd === "wait" && (code === EXIT_CLEAN || code === EXIT_FAILED)) {
      // A concurrent cleanup can replace or remove the record while the wait polls, so read the
      // settled one exactly once: an absent record means no branches to hand back, not a failure.
      // A record that fails validation or transfer is refused, so nothing was handed back — the
      // engine's clean exit must not stand as the wait's. The client already turns one of its
      // own branch-fetch failures against an engine's 0 into the same exit.
      try {
        const settled = recordedPathMap(resultsDir, cmd, { settings, cfg, git, inPlace, transferOnly: true });
        emitTransfers({ emit, rec: settled.rec, resultsDir, cfg, git, inPlace });
      } catch (e) {
        if (e instanceof NoRunRecordError) return code;
        say("err", e.message);
        return EXIT_FAILED;
      }
    } else if (cmd === "prune" && !argv.includes("--dry-run")) {
      if (code === 0) dropSnapshots(rec.pathMap, (e) => say("err", `swarm: ${e.message}`));
      writeWslRecord(resultsDir, rec);
    }
    return code;
  } catch (e) {
    dropSnapshots(created, () => {});
    say("err", e.message);
    return 1;
  } finally {
    if (staged) {
      try {
        rmSync(staged, { recursive: true, force: true });
      } catch (error) {
        say("err", "swarm: could not remove the staged manifest: " + error.message);
      }
    }
  }
}

/**
 * On SIGTERM, writes the stop file for the engine's `resultsDir:` and rewrites it every `STOP_REWRITE_MS`, since
 * the engine clears it once at start; the engine is never killed. Returns the stdout-line handler; its `end()`
 * stops all later writes, so a resume into the same directory is not stopped by this one.
 */
export function stopRunOnSigterm(proc = process, onError = () => {}, timer = setInterval) {
  let resultsDir = null;
  let terminated = false;
  let rewriting = null;
  let ended = false;
  const failed = new Set();
  const write = () => {
    if (ended) return;
    try {
      writeFileSync(stopPath(resultsDir), "");
    } catch (e) {
      if (failed.has(e.code)) return;
      failed.add(e.code);
      onError(e);
    }
  };
  const stop = () => {
    if (!terminated || resultsDir === null || ended) return;
    write();
    if (rewriting) return;
    rewriting = timer(write, STOP_REWRITE_MS);
    rewriting.unref();
  };
  proc.once("SIGTERM", () => {
    terminated = true;
    stop();
  });
  const onLine = (line) => {
    const dir = resultsDir === null ? RESULTS_DIR_LINE.exec(line)?.[1] : undefined;
    if (!dir) return;
    resultsDir = dir;
    stop();
  };
  onLine.end = () => {
    ended = true;
    if (rewriting) clearInterval(rewriting);
  };
  return onLine;
}

// The service and other plugin versions use this entry point.
export function workerMain(seams) {
  return runWorker({ handleExec, spawnEngine, stopRunOnSigterm }, seams);
}
