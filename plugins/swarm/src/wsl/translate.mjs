import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import { runsKeyFor } from "../config.mjs";
import { argsFingerprint, latestRunDir, latestRunDirOrNull, readManifestJson } from "../manifest.mjs";
import { unstartedRunSkeleton } from "../engine-lock.mjs";
import { legacyRunsRoot, outputRoot, runDirEmpty } from "../worktree.mjs";
import { isUnderRoot } from "../roots.mjs";
import { isWindowsPath, rewritePathText, winToWsl, wslToWin } from "./paths.mjs";
import { conflictRefusal } from "./run-dir-lookup.mjs";
import { resolveServiceRun, serviceRunDir, serviceRunsBase, serviceRunsRoot } from "./run-dirs.mjs";
import { swapAnchor } from "../results.mjs";
import { readWslRecord } from "../wsl-record.mjs";

const slash = (path) => path.replace(/\\/g, "/");
const UNC = /^[/\\]{2}/;
const wslShare = /^[/\\]{2}(wsl\$|wsl\.localhost)[/\\]([^/\\]+)(?=[/\\]|$)/i;
const absolute = /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\]|\/)/i;

const PATH_FIELDS = /^(cwd|manifest|repo|path|paths|dir|allowedRoots|.*(?:Dir|Root|Path))$/;

function suffixUnder(path, root) {
  const key = (value) => isWindowsPath(root) || UNC.test(root) ? slash(value).toLowerCase() : slash(value);
  const normalized = key(root).replace(/\/+$/, "");
  const candidate = key(path);
  return candidate === normalized || candidate.startsWith(normalized + "/") ? slash(path).slice(normalized.length) : null;
}

function appendPath(root, suffix) {
  if (!suffix) return root;
  const separator = root.includes("\\") ? "\\" : "/";
  return root.replace(/[/\\]+$/, "") + suffix.replaceAll("/", separator);
}

function rewriteTree(value, rewrite, field) {
  if (typeof value === "string") return rewrite(value, PATH_FIELDS.test(field));
  if (Array.isArray(value)) return value.map((item) => rewriteTree(item, rewrite, field));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      absolute.test(key) ? rewrite(key, true) : key, rewriteTree(item, rewrite, key),
    ]));
  }
  return value;
}

// Entries are service-owned repo pairs. Remember additional spellings seen on input for this reply.
export function createPathTranslator(entries, { toLocal = winToWsl, distro } = {}) {
  const spellings = new Map();
  let windowsRequester = false;
  let shareHost = "wsl.localhost";

  function remember(path, physical) {
    if (isWindowsPath(path) || wslShare.test(path)) {
      windowsRequester = true;
      shareHost = wslShare.exec(path)?.[1] ?? shareHost;
    }
    if (slash(physical) !== slash(path) && !spellings.has(physical)) spellings.set(physical, path);
  }

  for (const { logical, requester = logical, physical, snapshot } of entries) {
    remember(requester, physical);
    if (snapshot) remember(requester, snapshot);
  }

  function sourcePath(path) {
    const share = wslShare.exec(path);
    const local = share && distro?.toLowerCase() === share[2].toLowerCase()
      ? slash(path.slice(share[0].length)) || "/"
      : toLocal(path);
    if (typeof path === "string") remember(path, local);
    return local;
  }

  function inboundPath(path, { snapshot = true } = {}) {
    if (typeof path !== "string" || !absolute.test(path)) return path;
    const logical = wslToWin(path) ?? path;
    let best = null;
    for (const entry of entries) {
      const suffix = suffixUnder(logical, entry.logical);
      if (suffix !== null && (!best || entry.logical.length > best.entry.logical.length)) best = { entry, suffix };
    }
    const local = best ? appendPath((snapshot && best.entry.snapshot) || best.entry.physical, best.suffix) : sourcePath(path);
    remember(path, local);
    return local;
  }

  function outboundPath(path) {
    if ((!path.startsWith("/") && !isWindowsPath(path)) || wslShare.test(path)) return path;
    let best = null;
    for (const [physical, logical] of spellings) {
      const suffix = suffixUnder(path, physical);
      if (suffix !== null && (!best || physical.length > best.physical.length)) best = { physical, logical, suffix };
    }
    if (best) return appendPath(best.logical, best.suffix);
    if (!windowsRequester) return path;
    const windows = wslToWin(path);
    if (windows) {
      const spelling = [...spellings.values()].find((item) => item.slice(0, 2).toLowerCase() === windows.slice(0, 2).toLowerCase());
      if (spelling) return spelling.slice(0, 2) + (spelling.includes("\\") ? windows.slice(2) : slash(windows.slice(2)));
      return windows;
    }
    return distro && path.startsWith("/") ? "\\\\" + shareHost + "\\" + distro + path.replaceAll("/", "\\") : path;
  }

  function rewriteText(text, rewrite, roots, pathField) {
    if (pathField && !absolute.test(text)) return rewrite === inboundPath ? slash(text) : text;
    if (absolute.test(text) && (pathField || (!/[\r\n"'\x60<>|]/.test(text) && !/\s+[^/\\]*$/.test(text)))) return rewrite(text);

    return rewritePathText(text, rewrite, roots);
  }

  return {
    sourcePath,
    rememberPath: remember,
    inboundPath,
    inbound: (value) => rewriteTree(value, (text, pathField) => rewriteText(text, inboundPath, entries.map((entry) => entry.logical), pathField)),
    outbound: (value) => rewriteTree(value, (text, pathField) => rewriteText(text, outboundPath, [...spellings.keys()], pathField)),
    outboundPath,
  };
}

export function resolveRequester(base, path) {
  if (isWindowsPath(path) || UNC.test(path) || posix.isAbsolute(path)) return path;
  return (isWindowsPath(base) || UNC.test(base) ? win32 : posix).resolve(base, slash(path));
}

function manifestSource(requesterPath, paths) {
  // A path already readable here needs no translation: the local side of the map is this
  // filesystem, so translating a host-spelled path (a Windows path on a Windows host) only
  // names a mount spelling that cannot exist.
  if (existsSync(requesterPath)) return requesterPath;
  const snapshot = paths.inboundPath(requesterPath);
  return existsSync(snapshot) ? snapshot : paths.sourcePath(requesterPath);
}

// One pair per run: the service dir that actually holds it and the requester spelling it answers
// to. A spelling whose own key is empty during the cutover is paired with the other anchor's key.
function pairAt(root, serviceDir, fallbackSpelling) {
  let record = null;
  try { record = readWslRecord(serviceDir); } catch { /* no record yet */ }
  try {
    return resolveServiceRun(root, { key: basename(dirname(serviceDir)), name: basename(serviceDir), record, requesterDir: fallbackSpelling });
  } catch {
    return { serviceDir, requesterDir: fallbackSpelling };
  }
}

function pairForSpelling(requesterDir, root) {
  const spellings = [requesterDir, swapAnchor(requesterDir)].filter((value, index, all) => all.indexOf(value) === index);
  for (const spelling of spellings) {
    const dir = serviceRunDir(spelling, root);
    if (existsSync(dir)) return pairAt(root, dir, spelling);
  }
  return { serviceDir: serviceRunDir(requesterDir, root), requesterDir };
}

// A run's requester spelling: the manifest's own, else the newest default run, numbered from
// the service's dirs (a worktree run is filed under the repo's main checkout). During the
// cutover both the pre-move and output/ keys are searched miss-aware; a same-name pair applies
// the empty-side rule, and two populated sides (or two names) refuse rather than prefer one.
function serviceRunDirOf(raw, { file, requesterCwd, entries, args, heartbeatMs = 15_000 }) {
  if (typeof raw.resultsDir === "string" && raw.resultsDir) {
    return pairForSpelling(resolveRequester(requesterCwd, raw.resultsDir), serviceRunsRoot());
  }
  if (raw.resultsDir !== undefined) return null;
  const repo = entries.find(({ logical }) => isUnderRoot(wslToWin(requesterCwd) ?? requesterCwd, logical));
  if (!repo) return null;
  const project = runsKeyFor(repo.home ?? repo.logical);
  const root = serviceRunsRoot();
  const fingerprint = argsFingerprint(args);
  const outputBase = join(outputRoot(), project);
  const legacyBase = join(legacyRunsRoot(), project);
  const pairOf = (base, serviceDir) => pairAt(root, serviceDir, join(base, basename(serviceDir)));
  const found = [
    { base: outputBase, serviceDir: latestRunDirOrNull(serviceRunsBase(outputBase, root), file, fingerprint) },
    { base: legacyBase, serviceDir: latestRunDirOrNull(serviceRunsBase(legacyBase, root), file, fingerprint) },
  ].filter((side) => side.serviceDir);
  if (found.length === 0) {
    // Neither key holds a run of this name: mint <stem>-1 under the new key.
    return pairForSpelling(join(outputBase, basename(latestRunDir(serviceRunsBase(outputBase, root), file, fingerprint))), root);
  }
  if (found.length === 1) return pairOf(found[0].base, found[0].serviceDir);
  const [first, second] = found;
  // The same empty/skeleton-side rule resume applies — one implementation, in worktree.mjs.
  const emptySide = (dir) => runDirEmpty(dir, { heartbeatMs, isSkeleton: unstartedRunSkeleton });
  const firstEmpty = emptySide(first.serviceDir);
  const secondEmpty = emptySide(second.serviceDir);
  if (basename(first.serviceDir) === basename(second.serviceDir)) {
    if (firstEmpty !== secondEmpty) {
      const kept = firstEmpty ? second : first;
      return pairOf(kept.base, kept.serviceDir);
    }
    if (firstEmpty && secondEmpty) return pairOf(outputBase, join(serviceRunsBase(outputBase, root), basename(first.serviceDir)));
  }
  const dirs = found.map((side) => side.serviceDir);
  throw new Error(conflictRefusal(dirs, { what: "WSL service keys" }));
}

// The dispatch gate keys on authored bytes; keep their paths alongside the staged files.
export function stageManifest({ manifestPath, cwd, fromRegistry, entries, args, paths, dir, heartbeatMs }) {
  const file = manifestSource(manifestPath, paths);
  const authored = join(dir, "authored");
  mkdirSync(authored, { mode: 0o700 });
  const rootCopy = join(authored, "root.json");
  copyFileSync(file, rootCopy);
  const raw = readManifestJson(rootCopy);
  const destination = join(dir, basename(file));
  const original = { manifestFiles: [rootCopy] };
  const staged = { manifestFiles: [destination] };
  const manifest = paths.inbound(raw);
  const requesterCwd = typeof raw?.cwd === "string" && raw.cwd ? resolveRequester(cwd, raw.cwd) : cwd;
  // The configured lease, not the 15 s shipped default: a slower heartbeat must not make
  // startup residue look stale and change which side of a same-run pair wins.
  const located = serviceRunDirOf(raw, { file, requesterCwd, entries, args, heartbeatMs });
  if (located) {
    manifest.resultsDir = located.serviceDir;
    paths.rememberPath(paths.outboundPath(located.requesterDir), located.serviceDir);
  }
  const childBase = fromRegistry ? dirname(manifestPath) : requesterCwd;
  for (const [index, task] of (Array.isArray(raw.tasks) ? raw.tasks : []).entries()) {
    if (typeof task?.manifest !== "string" || !task.manifest) continue;
    const child = resolveRequester(childBase, task.manifest);
    const childSource = manifestSource(child, paths);
    const childDestination = join(dir, "child-" + index, basename(childSource));
    mkdirSync(dirname(childDestination), { mode: 0o700 });
    const childCopy = join(authored, "child-" + index + ".json");
    copyFileSync(childSource, childCopy);
    writeFileSync(childDestination, JSON.stringify(paths.inbound(readManifestJson(childCopy))), { mode: 0o600 });
    manifest.tasks[index].manifest = childDestination;
    original.manifestFiles.push(childCopy);
    staged.manifestFiles.push(childDestination);
    paths.rememberPath(paths.outboundPath(child), childDestination);
  }
  writeFileSync(destination, JSON.stringify(manifest), { mode: 0o600 });
  paths.rememberPath(paths.outboundPath(manifestPath), destination);
  return { destination, original, staged };
}
