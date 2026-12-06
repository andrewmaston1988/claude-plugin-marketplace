// Request handling for the WSL swarm service: clones and snapshots the requester's repos, runs
// the engine inside the distro against them, streams its output, and moves branches back.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { loadConfig, swarmHome, wslSettings } from "../config.mjs";
import { clearValidated, markValidated, unvalidatedRefusal } from "../validated.mjs";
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
import { ensurePluginCopy, pluginIdentity } from "./plugin-copy.mjs";
import { pushBack, prunePushed, readWslRecord, writeWslRecord } from "./push-back.mjs";
import { runGit } from "./repos.mjs";
import { SERVICE_DIR, allowedRoots, checkRecordedPaths, dropSnapshots, isExt4Path, isInPlace, preparePathMap, recordedPathMap, retireSnapshots } from "./request-repos.mjs";

const PLUGIN_ROOT = "~/.swarm/plugin";

const SERVED_COMMANDS = new Set(["validate", "run", "ask", "prune", "models", "quota", "usage", "mcp", "plugins"]);

const RESULTS_DIR_LINE = /^resultsDir: (.+)$/;
const WATCH_LINE = /^(watch:\s+node )(.+?) status (.+) --watch$/;

const STOP_REWRITE_MS = 2000;

// A config's file is named by its content, so concurrent requests with different configs never share
// one and identical configs share one. Nothing removes it: a detached engine may read it later.
function writeDerivedConfigByContent(cfg) {
  const hash = createHash("sha256").update(JSON.stringify(cfg)).digest("hex").slice(0, 16);
  const path = join(homedir(), SERVICE_DIR, `config-${hash}.json`);
  const staged = writeDerivedConfig(cfg, `${path}.${randomUUID().slice(0, 8)}.tmp`);
  renameSync(staged, path);
  return path;
}

// Whether the engine's output says the claim on the run dir is held by a live engine: matches the
// engine's own refusal wording for each verb it claims under, built from `lockRefusal` so the two cannot drift.
function refusedForLiveEngine(lines) {
  const [DIR, PID] = ["\u0001dir\u0001", "\u0001pid\u0001"];
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const shape = (verb, pid) => escape(lockRefusal(DIR, pid, verb)).replaceAll(escape(DIR), ".+").replaceAll(escape(PID), "\\d+(?: on [^)]+)?");
  const refusal = new RegExp(["asking", "re-running"].flatMap((verb) => [shape(verb, PID), shape(verb, null)]).join("|"));
  return lines.some((line) => refusal.test(line));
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
  if (!["validate", "run", "ask", "prune"].includes(cmd)) return -1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--args" || argv[i] === "--model") i++;
    else if (!argv[i].startsWith("--")) return cmd === "ask" || cmd === "prune" || isPathRef(argv[i]) ? i : -1;
  }
  return -1;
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

function withNodeFirst(env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return { ...env, [key]: [dirname(process.execPath), env[key]].filter(Boolean).join(delimiter) };
}

// The `branch` column of every freed row `swarm prune` printed.
function prunedBranches(lines) {
  const branches = [];
  for (const line of lines) {
    const m = /^ {2}(.+?) {2}[\d.]+ GB {2}(\S+)/.exec(line);
    if (m && !m[2].startsWith("(")) branches.push(m[2]);
  }
  return branches;
}

// pushBack and prunePushed see the cloned repos only: a repo used in place is the requester's own.
function onClones(rec, fn) {
  const view = { ...rec, pathMap: rec.pathMap.filter((entry) => !isInPlace(entry)) };
  const result = fn(view);
  rec.pushed = view.pushed;
  rec.failures = view.failures;
  return result;
}

// Records a run's path map and snapshots as soon as the engine names its results directory, so a service
// killed mid-run leaves its snapshots on record. Returns `{ previous }`, the record it replaced (null when there
// was none), or null when nothing was written.
function recordRunStart(resultsDir, entries, say) {
  if (!resultsDir) return null;
  try {
    const previous = readWslRecord(resultsDir);
    const older = (previous?.pathMap ?? []).filter((entry) => entry.snapshot && !entries.some((e) => e.snapshot === entry.snapshot));
    writeWslRecord(resultsDir, { ...previous, host: hostId(), pathMap: [...entries, ...older], pushed: previous?.pushed ?? {}, failures: previous?.failures ?? [] });
    return { previous };
  } catch (e) {
    say("err", `swarm: could not record the run in ${resultsDir}: ${e.message}`);
    return null;
  }
}

/**
 * Serves one exec request: returns the engine's exit code. `emit({ s, line })` streams each output line.
 * Seams default to production: `spawnEngine` runs the child, `git` is the clone/snapshot runner, `toLocal`
 * maps a Windows-spelled path to where this process can read it, `inPlace` says whether a repo is used where it
 * stands rather than cloned, `stopped` says whether the client has left (a run that is stopped before the engine
 * spawns is dropped).
 */
export async function handleExec(req, { emit, spawnEngine: engine = spawnEngine, git = runGit, toLocal = winToWsl, inPlace = isExt4Path, stopped = () => false, onEngineLine = () => {} } = {}) {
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
  if (!SERVED_COMMANDS.has(cmd)) {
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
    const copy = ensurePluginCopy(pluginSrc, pluginIdentity(pluginSrc), PLUGIN_ROOT);

    let entries;
    let rec = null;
    let resultsDir = null;
    const pathAt = pathArgIndex(cmd, argv);
    if (cmd === "ask" || cmd === "prune") {
      if (pathAt === -1) {
        say("err", `swarm: ${cmd} needs a results directory`);
        return 1;
      }
      resultsDir = source.sourcePath(resolveRequester(req.cwd, argv[pathAt]));
      // Refused before the clones are synced, so a live run's clones and record are left alone.
      const refusal = cmd === "prune" ? pruneRefusal(resultsDir, cfg) : null;
      if (refusal) {
        say("err", refusal);
        return 1;
      }
      ({ rec, entries } = recordedPathMap(resultsDir, cmd, { settings, cfg, git, inPlace }));
    } else if (cmd === "validate" || cmd === "run") {
      entries = preparePathMap(req, { settings, cfg, snapshots: cmd === "run", toLocal: source.sourcePath, git, inPlace });
      created = entries;
    } else {
      entries = [];
    }

    paths = createPathTranslator(entries, { toLocal, distro: settings.distro });
    const cwd = paths.inboundPath(req.cwd, { snapshot: cmd === "run" });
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

    if (cmd === "run" || cmd === "validate") {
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
      paths.sourcePath(resolveRequester(req.cwd, argv[pathAt]));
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

    if (cmd === "run" && manifests) {
      const refusal = unvalidatedRefusal(manifests.original, args, argv[pathAt < 0 ? 0 : pathAt]);
      if (refusal) {
        dropSnapshots(created, () => {});
        emit({ s: "err", line: refusal });
        return 1;
      }
      markValidated(manifests.staged, translatedArgs);
    }

    const stdout = [];
    const stderr = [];
    const resolved = [];
    let collectingResolved = false;
    let started = null;
    const code = await engine(
      { file: process.execPath, args: [join(copy, "scripts", "swarm.mjs"), cmd, ...translatedArgv], cwd, env },
      (s, line) => {
        onEngineLine(s, line);
        if (s === "out") {
          stdout.push(line);
          if (cmd === "run" && started === null) started = recordRunStart(RESULTS_DIR_LINE.exec(line)?.[1], entries, say);
        } else stderr.push(line);
        if (s === "out" && cmd === "validate" && argv.includes("--resolved")) {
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
    if (cmd === "validate" && manifests) {
      if (code === 0) markValidated(manifests.original, args);
      else clearValidated(manifests.original, args);
    }

    if ((cmd === "ask" || cmd === "run") && code !== 0 && refusedForLiveEngine(stderr)) {
      dropSnapshots(created, () => {});
      return code;
    }

    if (cmd === "run") {
      resultsDir = stdout.map((l) => RESULTS_DIR_LINE.exec(l)?.[1]).find(Boolean) ?? null;
      if (resultsDir === null) {
        dropSnapshots(created, () => {});
        return code;
      }
      const previous = started ? started.previous : readWslRecord(resultsDir);
      rec = { ...previous, pathMap: entries, pushed: previous?.pushed ?? {}, failures: previous?.failures ?? [] };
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
      created = [];
    }
    if (cmd === "run" || cmd === "ask") {
      rec.host = hostId();
      const runPrefix = `${cfg.worktreeBranchPrefix || "swarm/"}${runScopeKey(resultsDir)}/`;
      const { pushed, failed } = onClones(rec, (clones) => {
        // New records can name the snapshot as the repo; old records can name the clone.
        const aliases = clones.pathMap.filter((entry) => entry.snapshot)
          .map((entry) => ({ ...entry, physical: entry.snapshot }));
        clones.pathMap = [...clones.pathMap, ...aliases];
        return pushBack(resultsDir, clones, { runPrefix, inPlace: rec.pathMap.filter(isInPlace) });
      });
      for (const { branch, sha } of pushed) say("out", `swarm: pushed ${branch} (${sha.slice(0, 12)}) back to the logical repo`);
      for (const { branch, reason } of failed) say("err", `swarm: could not push ${branch}: ${reason}`);
      writeWslRecord(resultsDir, rec);
    } else if (cmd === "prune" && !argv.includes("--dry-run")) {
      const { deleted, kept } = onClones(rec, (clones) => prunePushed(clones, prunedBranches(stdout)));
      for (const branch of deleted) say("out", `swarm: deleted ${branch} from the logical repo`);
      for (const { branch, reason } of kept) say("err", `swarm: kept ${branch} in the logical repo: ${reason}`);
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
 * Writes the run's stop file when `proc` gets SIGTERM, for the results directory the engine names on its
 * `resultsDir:` line; a SIGTERM that comes first waits for that line. The engine clears a stop file once as it
 * starts, so the file is rewritten every `STOP_REWRITE_MS` (on `timer`) until the engine has exited. The
 * engine is never killed: it stops cooperatively. Returns the function to hand each of the engine's stdout lines to;
 * its `end()`, called once the engine has exited, stops every later write, so a run resumed into the same results
 * directory is never stopped by this one.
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

/**
 * The entry point of an exec worker process: reads one request as JSON from stdin, serves it with
 * `handleExec`, and writes each output line as `{ s, line }` and the exit code as `{ exit }` to stdout,
 * which the service relays. A run's worker that gets SIGTERM stops its run through the stop file; an ask or prune
 * worker carries on to the end, so its push-back and record write still happen.
 * `seams` are handleExec's, for tests.
 */
export async function workerMain(seams = {}) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const write = (msg) => new Promise((done) => process.stdout.write(JSON.stringify(msg) + "\n", done));
  let pending = Promise.resolve();
  let stopOnLine = null;
  let terminated = false;
  const emit = (msg) => {
    pending = pending.then(() => write(msg));
  };
  let code;
  try {
    const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    // Without a listener SIGTERM ends the worker before push-back and the record write, while the engine goes on.
    if (req.cmd === "run" || req.cmd === "ask" || req.cmd === "prune") {
      process.once("SIGTERM", () => {
        terminated = true;
      });
    }
    if (req.cmd === "run") {
      stopOnLine = stopRunOnSigterm(process, (e) => emit({ s: "err", line: `swarm: could not write the stop file: ${e.message}` }));
    }
    const engine = seams.spawnEngine ?? spawnEngine;
    const spawnThenEnd = async (...args) => {
      try {
        return await engine(...args);
      } finally {
        stopOnLine?.end();
      }
    };
    code = await handleExec(req, {
      ...seams, emit, stopped: () => terminated, spawnEngine: spawnThenEnd,
      onEngineLine: (s, line) => { if (s === "out") stopOnLine?.(line); },
    });
  } catch (e) {
    emit({ s: "err", line: e.message });
    code = 1;
  }
  await pending;
  await write({ exit: code });
}
