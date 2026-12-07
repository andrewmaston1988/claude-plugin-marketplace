import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import { swarmHome, runsKeyFor } from "../config.mjs";
import { argsFingerprint, latestRunDir, readManifestJson } from "../manifest.mjs";
import { isUnderRoot } from "../roots.mjs";
import { isWindowsPath, rewritePathText, winToWsl, wslToWin } from "./paths.mjs";
import { serviceRunDir, serviceRunsBase, serviceRunsRoot } from "./run-dirs.mjs";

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
  const snapshot = paths.inboundPath(requesterPath);
  return existsSync(snapshot) ? snapshot : paths.sourcePath(requesterPath);
}

// The run dir in the requester's spelling: the manifest's own, else the newest default run of this
// manifest, numbered from the service's dirs, since those are the ones that hold the runs. A run from a
// worktree is filed under the repo's main checkout (`home`), as a Windows-local run is.
function runDirOf(raw, { file, requesterCwd, entries, args }) {
  if (typeof raw.resultsDir === "string" && raw.resultsDir) return resolveRequester(requesterCwd, raw.resultsDir);
  if (raw.resultsDir !== undefined) return null;
  const repo = entries.find(({ logical }) => isUnderRoot(wslToWin(requesterCwd) ?? requesterCwd, logical));
  if (!repo) return null;
  const base = join(swarmHome(), "runs", runsKeyFor(repo.home ?? repo.logical));
  return join(base, basename(latestRunDir(serviceRunsBase(base, serviceRunsRoot()), file, argsFingerprint(args))));
}

// The dispatch gate keys on authored bytes; keep their paths alongside the staged files.
export function stageManifest({ manifestPath, cwd, fromRegistry, entries, args, paths, dir }) {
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
  const requesterDir = runDirOf(raw, { file, requesterCwd, entries, args });
  if (requesterDir) {
    manifest.resultsDir = serviceRunDir(requesterDir, serviceRunsRoot());
    paths.rememberPath(paths.outboundPath(requesterDir), manifest.resultsDir);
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
