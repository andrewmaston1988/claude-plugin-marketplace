// The Windows side of the WSL swarm service: sends an engine subcommand to the service in the
// distro, streams its output back with paths translated, and keeps the distro up while it runs.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { enginePath, getConfig, swarmHome, userConfigPath, wslSettings } from "../config.mjs";
import { defaultCommits } from "../landed.mjs";
import { argsFingerprint, defaultResultsDir, readManifestJson, realRepoToplevel } from "../manifest.mjs";
import { manifestCwd } from "../manifest-top.mjs";
import { makeGit } from "../prune.mjs";
import { resolveRef } from "../registry.mjs";
import { out as defaultOut, err as defaultErr } from "../ui.mjs";
import { WSL_RECORD } from "../wsl-record.mjs";
import { captureRepo, collectLogicalRepos } from "./capture.mjs";
import { readToken, tokenPath as tokenPathOf } from "./distro.mjs";
import { SERVICE_SHIM, isWindowsPath, winToWsl, wslToWin } from "./paths.mjs";
import { PLUGIN_DIR as PLUGIN_ROOT, pluginIdentity } from "./plugin-copy.mjs";
import { PROTOCOL, refusalOf } from "./service.mjs";
import { cloneOrigin, gitRemoteUrl, runRemoteGit } from "./remote.mjs";
import { SNAPSHOT_REF_PREFIX } from "./repos.mjs";
import { fetchRunBranches } from "./push-back.mjs";
import { mirrorRuns, readMirrorMark, stopMirroredRun } from "./run-mirror.mjs";
import { FORWARDED, STAYS_PUT, affinityFor, readManifestHost, shouldForward, startedRefusal } from "./route.mjs";

const HEALTH_POLL_MS = 500;
const HEALTH_WAIT_MS = 15_000;
const MNT_PATH = /\/mnt\/[A-Za-z]\/[^\s"'`]*/g;
const RESULTS_LINE = /^(resultsDir:\s+)(.+)$/;
const WATCH_LINE = /^(watch:\s+)node \S+ status (.+) --watch$/;
const MANIFEST_CMDS = new Set(["run", "validate"]);
const RUN_DIR_CMDS = new Set(["run", "ask", "prune", "wait"]);
const TRANSIENT_TRANSPORT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const GIT_TRANSPORT_FAILURE = /connection (?:was )?reset|recv failure|failed to connect|empty reply/i;

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const serviceBase = (settings) => `http://127.0.0.1:${settings.port}/${PROTOCOL}`;
const startArgs = (distro) => ["-d", distro, "--", "systemctl", "--user", "start", "swarm-service"];
const holdArgs = (distro) => ["-d", distro, "--exec", "/bin/sh", "-c", `exec "$HOME/${SERVICE_SHIM}" service hold`];
// The keepalive must outlive this process and show no window. A detached wsl.exe opens its own
// visible console (windowsHide is inert beside it); an attached one dies with us. `start /b`
// does both, and passes the sh -c string through intact.
const hiddenLaunchArgs = (args) => ["/c", "start", "", "/b", "wsl.exe", ...args];

async function probe(base, token, fetchImpl) {
  try {
    return await fetchImpl(`${base}/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2_000) });
  } catch {
    return null;
  }
}

// A wsl.exe child we never wait on: its spawn errors go to onError, else to the health poll.
function launch(spawnImpl, file, args, options, onError = () => {}) {
  const child = spawnImpl(file, args, { windowsHide: true, ...options });
  child.on("error", onError);
  child.unref();
  return child;
}

async function pushRepos(ref, args, cwd, { base, token, fetchImpl, remoteGit }) {
  const dirs = collectLogicalRepos(ref.path, args, cwd, { fromRegistry: ref.source !== "path" });
  const runId = randomUUID();
  const repos = [];
  for (const [index, dir] of dirs.entries()) {
    const remote = cloneOrigin(dir);
    const repo = captureRepo(dir, index === 0 ? runId : runId + "-" + index);
    const url = gitRemoteUrl(base, remote.name);
    const reply = await registerRepo(url, token, remote, fetchImpl);
    if (!reply.ok) throw new Error(await refusalOf(reply));
    // The service receives Git objects only. The local pre-push hook may contact LFS or another remote.
    await pushWithRetry(remoteGit, ["push", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", url, repo.snapshot + ":" + repo.snapshot], { cwd: dir, token, url });
    repos.push({ ...repo, remote });
  }
  return repos;
}

async function registerRepo(url, token, remote, fetchImpl) {
  const init = {
    method: "PUT",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ logical: remote.logical }),
  };
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    if (!TRANSIENT_TRANSPORT_CODES.has(error?.cause?.code)) throw error;
    try {
      return await fetchImpl(url, init);
    } catch (retryError) {
      retryError.firstError = error;
      throw retryError;
    }
  }
}

async function pushWithRetry(remoteGit, args, access) {
  try {
    return await remoteGit(args, access);
  } catch (error) {
    if (!GIT_TRANSPORT_FAILURE.test(error?.message ?? "")) throw error;
    try {
      return await remoteGit(args, access);
    } catch (retryError) {
      retryError.firstError = error;
      throw retryError;
    }
  }
}

// The default-branch tips of the repos a run used, read here on Windows and pushed into the
// service's clones under transient snapshot refs: a clone only ever receives snapshot refs, so
// without them a forwarded prune can never see a squash landing on the requester's default
// branch. Every failure drops that repo's proof: without a base the row stays unlanded.
async function pushLandedBases(dir, { base, token, remoteGit, git }, err) {
  let record;
  try {
    record = JSON.parse(readFileSync(join(dir, WSL_RECORD), "utf8"));
  } catch {
    return { bases: [], refs: [] };
  }
  const repos = new Map();
  for (const entry of Array.isArray(record?.pathMap) ? record.pathMap : []) {
    if (typeof entry?.logical !== "string") continue;
    let remote;
    try {
      remote = cloneOrigin(entry.logical);
    } catch {
      continue;
    }
    if (!repos.has(remote.name)) repos.set(remote.name, { ...remote, dir: entry.logical, shas: new Set() });
    for (const sha of defaultCommits(entry.logical, git)) repos.get(remote.name).shas.add(sha);
  }
  const id = randomUUID();
  const bases = [];
  const refs = [];
  for (const repo of repos.values()) {
    const url = gitRemoteUrl(base, repo.name);
    let index = 0;
    for (const sha of repo.shas) {
      const ref = `${SNAPSHOT_REF_PREFIX}prune-${id}-${index++}`;
      try {
        await remoteGit(["push", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", url, `${sha}:${ref}`], { cwd: repo.dir, token, url });
        bases.push(sha);
        refs.push({ url, ref, cwd: repo.dir });
      } catch (error) {
        err(`swarm: could not push a landing base for ${repo.name} — ${error.message}`);
      }
    }
  }
  return { bases, refs };
}

// The pushed refs are transient: the objects outlive them, so prune keeps its proof while the
// clone does not accumulate one ref per prune. A failed delete is harmless and not reported.
async function dropLandedRefs(refs, { remoteGit, token }) {
  for (const { url, ref, cwd } of refs) {
    try {
      await remoteGit(["push", "--no-verify", "--no-follow-tags", url, ":" + ref], { cwd, token, url });
    } catch {
      // Left for the clone's next prune; an unreachable ref costs only space.
    }
  }
}

async function* lines(body) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    const parts = pending.split("\n");
    pending = parts.pop();
    yield* parts;
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

// The resultsDir and watch lines carry one path, which may hold spaces, so all of it is translated.
function translate(line) {
  const results = RESULTS_LINE.exec(line);
  if (results) return `${results[1]}${wslToWin(results[2]) ?? results[2]}`;
  const watch = WATCH_LINE.exec(line);
  if (watch) return `${watch[1]}node ${enginePath()} status ${wslToWin(watch[2]) ?? watch[2]} --watch`;
  return line.replace(MNT_PATH, (p) => wslToWin(p) ?? p);
}

export async function forward(cmd, rest, opts = {}) {
  const {
    cfg,
    env = process.env,
    fetchImpl = fetch,
    spawnImpl = spawn,
    remoteGit = runRemoteGit,
    git = makeGit(spawnSync),
    out = defaultOut,
    err = defaultErr,
    resolveManifestRef,
    parseArgsFlag,
    sleep = delay,
    healthWaitMs = HEALTH_WAIT_MS,
  } = opts;
  const settings = wslSettings(cfg);
  const tokenPath = tokenPathOf(swarmHome(env));
  const token = readToken(swarmHome(env), { missingOk: true });
  if (token === null) {
    err(`swarm: no WSL service token at ${tokenPath} — run swarm service install`);
    return 1;
  }
  if (token === "") {
    err(`swarm: ${tokenPath} is empty — run swarm service install`);
    return 1;
  }

  const base = serviceBase(settings);
  let res = await probe(base, token, fetchImpl);
  if (res === null) {
    launch(spawnImpl, "wsl.exe", startArgs(settings.distro), { stdio: "ignore" });
    for (let waited = 0; res === null && waited < healthWaitMs; waited += HEALTH_POLL_MS) {
      await sleep(HEALTH_POLL_MS);
      res = await probe(base, token, fetchImpl);
    }
    if (res === null) {
      err(`swarm: the WSL service is not answering on 127.0.0.1:${settings.port} — start it with: wsl.exe -d ${settings.distro} -- systemctl --user start swarm-service`);
      return 1;
    }
  }
  if (!res.ok) {
    err(`swarm: the WSL service refused the health check — ${await refusalOf(res)}`);
    return 1;
  }
  await res.text();
  // WSL stops an idle distro ~15s after its last wsl.exe client exits, so every forwarded command
  // holds it, not only a run: a validate's model discovery alone outlasts that window.
  launch(spawnImpl, "cmd.exe", hiddenLaunchArgs(holdArgs(settings.distro)), { stdio: "ignore" }, (e) => err(`swarm: the WSL keepalive could not start (${e.message}) — run swarm service install`));

  const ref = MANIFEST_CMDS.has(cmd) && rest[0] !== undefined ? resolveManifestRef(rest[0]) : null;
  const at = runDirArgIndex(cmd, rest);
  const named = rest.map((a, i) => (i === at ? absoluteArg(a) : a));
  const argv = (ref ? [ref.path, ...named.slice(1)] : named).map((a, i) => ((ref && i === 0) || i === at ? winToWsl(a) : a));
  let repos = [];
  try {
    if (ref) repos = await pushRepos(ref, parseArgsFlag(rest), process.cwd(), { base, token, fetchImpl, remoteGit });
  } catch (error) {
    const first = error.firstError;
    const codes = [...new Set([first?.cause?.code, error.cause?.code].filter(Boolean))];
    const earlier = first && first.message !== error.message ? ` — the first attempt: ${first.message}` : "";
    err("swarm: could not push the WSL snapshot — " + error.message + (codes.length ? ` (${codes.join(", ")})` : "") + earlier);
    return 1;
  }
  // A prune can only prove a branch landed against a default branch its clones hold, so the
  // requester's tips are pushed first and named in the request. Fail-closed: without them prune
  // behaves exactly as before.
  let landed = { bases: [], refs: [] };
  if (cmd === "prune" && at !== -1) {
    landed = await pushLandedBases(named[at], { base, token, remoteGit, git }, err);
  }
  const body = {
    cmd,
    argv,
    cwd: process.cwd(),
    version: pluginIdentity(PLUGIN_ROOT),
    pluginRoot: PLUGIN_ROOT,
    configPath: resolve(userConfigPath(env.SWARM_CONFIG, env)),
    sessionId: env.CLAUDE_CODE_SESSION_ID || null,
    repos,
    ...(landed.bases.length && { bases: landed.bases }),
  };

  const access = { remoteGit, token };
  let reply;
  try {
    reply = await fetchImpl(`${base}/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    await dropLandedRefs(landed.refs, access);
    err(`swarm: lost the WSL service while sending the request — ${e.message}`);
    return 1;
  }
  if (!reply.ok) {
    await dropLandedRefs(landed.refs, access);
    err(`swarm: the WSL service refused the request — ${await refusalOf(reply)}`);
    return 1;
  }
  let exit = null;
  const transfers = [];
  let resultsDir = null;
  let previewed = false;
  // Only a read that throws is a dropped stream; a bad frame or a failed writer is reported as itself.
  let streamError = null;
  try {
    try {
      const stream = lines(reply.body);
      for (;;) {
        let next;
        try {
          next = await stream.next();
        } catch (error) {
          // A restarted service cuts the stream. Only a run keeps working without us, and its
          // resultsDir is the handle to follow it with.
          streamError = error;
          break;
        }
        if (next.done) break;
        const line = next.value;
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.exit !== undefined) {
          exit = msg.exit;
          // The service delivered the exit code; a failure to close the response must not replace it.
          try {
            await stream.return?.();
          } catch (error) {
            err(`swarm: could not close the WSL service stream — ${error.message}`);
          }
          break;
        }
        if (msg.git) transfers.push(msg.git);
        else {
          const results = RESULTS_LINE.exec(msg.line);
          if (cmd === "run" && results && resultsDir === null) resultsDir = results[2];
          if (msg.line.startsWith("confirm: ")) previewed = true;
          (msg.s === "err" ? err : out)(translate(msg.line));
        }
      }
    } catch (error) {
      err(`swarm: ${error.message}`);
      return 1;
    }
    if (exit === null) {
      // A preview dispatched nothing to follow: its `confirm:` line is the whole reply.
      if (streamError !== null && cmd === "run" && resultsDir !== null && !previewed) {
        err(`swarm: lost the WSL service stream — the client is following the run's state with swarm wait ${wslToWin(resultsDir) ?? resultsDir}`);
        return forward("wait", [wslToWin(resultsDir) ?? resultsDir], opts);
      }
      err("swarm: the WSL service ended the stream without an exit code");
      return 1;
    }
  } finally {
    await dropLandedRefs(landed.refs, access);
  }
  for (const transfer of transfers) {
    try {
      const { fetched, failed } = await fetchRunBranches(transfer, { base, token, remoteGit });
      for (const { branch, sha } of fetched) out("swarm: fetched " + branch + " (" + sha.slice(0, 12) + ")");
      for (const { branch, reason } of failed) err("swarm: could not fetch " + branch + ": " + reason);
      if (failed.length && exit === 0) exit = 1;
    } catch (error) {
      err("swarm: could not fetch WSL run branches — " + error.message);
      if (exit === 0) exit = 1;
    }
  }
  if (RUN_DIR_CMDS.has(cmd)) {
    const mirror = await mirrorFrom({ base, token, fetchImpl });
    if (mirror.error) err("swarm: could not mirror the WSL run dirs — " + mirror.error);
    for (const { dir, reason } of mirror.skipped ?? []) err("swarm: could not mirror " + dir + ": " + reason);
  }
  return exit;
}

async function mirrorFrom(access) {
  try {
    return await mirrorRuns(access);
  } catch (error) {
    return { error: error.message };
  }
}

// The service's address and token, or null when no WSL service is set up on this machine.
function serviceAccess(cfg, env, fetchImpl) {
  const settings = wslSettings(cfg);
  const token = settings && readToken(swarmHome(env), { missingOk: true });
  return token ? { base: serviceBase(settings), token, fetchImpl } : null;
}

/**
 * Refreshes this machine's copies of the service's run dirs, for the readers that follow. Never starts the
 * service: while it is down a reader sees the last copy. Null when no WSL service is set up, else
 * `{ mirrored, skipped }` or `{ error }`.
 */
export async function refreshRunMirror({ cfg = getConfig(), env = process.env, fetchImpl = fetch } = {}) {
  const access = serviceAccess(cfg, env, fetchImpl);
  return access && mirrorFrom(access);
}

/** `refreshRunMirror` before a reader of `dir`: a failure is told only when `dir` is a WSL run's copy. */
export async function refreshForReader(dir, say, deps) {
  const mirror = await refreshRunMirror(deps);
  if (mirror?.error && dir && readMirrorMark(resolve(dir))) {
    say(`swarm: the WSL service did not answer (${mirror.error}) — ${dir} is the last copy fetched`);
  }
}

/**
 * Stops a WSL run through the service when `dir` is its mirror, where the stop file a local `swarm stop`
 * writes would never reach the engine. False when `dir` is not a mirror; throws when the service refuses.
 */
export async function stopWslRun(dir, { cfg = getConfig(), env = process.env, fetchImpl = fetch } = {}) {
  if (!readMirrorMark(dir)) return false;
  const access = serviceAccess(cfg, env, fetchImpl);
  if (!access) throw new Error(`${dir} mirrors a WSL run, and no WSL service is set up here — run swarm service install`);
  await stopMirroredRun(dir, access);
  return true;
}

// The run dir loadManifest would use: the manifest's own resultsDir, else the default filed
// under its repo, resolved the way loadManifest resolves it. Null when the manifest cannot be
// read or parsed (the engine reports that); any other error propagates.
function runDirOf(rest, cwd, env, parseArgsFlag) {
  let ref;
  let raw;
  try {
    ref = resolveRef(rest[0], cwd, env);
    raw = readManifestJson(ref.path);
  } catch {
    return null;
  }
  const effective = manifestCwd(raw, cwd, []);
  if (raw.resultsDir) return resolve(effective, raw.resultsDir);
  const toplevel = realRepoToplevel(effective);
  if (!toplevel) return null;
  return defaultResultsDir(resolve(cwd, ref.path), toplevel, argsFingerprint(parseArgsFlag(rest)));
}

// A named path made absolute against the cwd, unless it is already absolute: a Windows path, or the
// distro's own spelling the run-stream fallback hands to `wait`.
const absoluteArg = (a) => (isWindowsPath(a) || posix.isAbsolute(a) ? a : resolve(process.cwd(), a));

// The position of the run dir that `ask`, `prune` and `wait` name in their arguments, or -1.
function runDirArgIndex(cmd, rest) {
  if (cmd === "prune") return rest.findIndex((a) => !a.startsWith("--"));
  if (cmd === "ask" || cmd === "wait") {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--model" || rest[i] === "--timeout") i += 1;
      else return i;
    }
  }
  return -1;
}

// The run dir a command names: `run` names a manifest whose run dir is worked out from it; `ask`
// and `prune` name the dir itself, read the way their commands read it. Undefined when none is named.
function namedRunDir(cmd, rest, cwd, env, parseArgsFlag) {
  if (cmd === "run") return rest[0] === undefined ? undefined : runDirOf(rest, cwd, env, parseArgsFlag);
  const at = runDirArgIndex(cmd, rest);
  return at === -1 ? undefined : resolve(cwd, rest[at]);
}

// The dispatch hook: the exit code of a forwarded request, or null to run it locally.
export async function routeRequest(cmd, rest, deps = {}) {
  // `mcp set` and `plugins set` edit the operator's own config; the service's derived copy would throw that edit away.
  if (!FORWARDED.has(cmd) || ((cmd === "mcp" || cmd === "plugins") && rest[0] === "set")) return null;
  const cfg = deps.cfg ?? getConfig();
  const settings = wslSettings(cfg);
  if (settings === null) return null;
  const env = deps.env ?? process.env;
  const say = deps.out ?? defaultOut;
  const complain = deps.err ?? defaultErr;
  const host = readManifestHost(cmd, rest, process.cwd());
  const dir = namedRunDir(cmd, rest, process.cwd(), env, deps.parseArgsFlag);
  if (dir !== undefined) {
    const affinity = dir === null ? { route: null, notice: null, refusal: null } : affinityFor(dir, host);
    if (affinity.refusal) {
      complain(`swarm: ${affinity.refusal}`);
      return 1;
    }
    if (affinity.route === "local" && process.platform !== "win32") {
      complain(`swarm: ${startedRefusal("on windows", `resume it from a Windows session — ${STAYS_PUT}`)}`);
      return 1;
    }
    if (affinity.notice) say(`swarm: ${affinity.notice}`);
    if (affinity.route === "local") return null;
    if (affinity.route === "forward") {
      if (!shouldForward(cmd, cfg, { env, host: null })) {
        complain(`swarm: ${startedRefusal("in WSL", `resume it from Windows or from ${settings.distro}`)}`);
        return 1;
      }
      return forward(cmd, rest, { ...deps, cfg, env });
    }
  }
  return shouldForward(cmd, cfg, { env, host }) ? forward(cmd, rest, { ...deps, cfg, env }) : null;
}
