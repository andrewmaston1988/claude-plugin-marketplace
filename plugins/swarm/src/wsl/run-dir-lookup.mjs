// The run-dir lookup the WSL client routes on: the manifest's own resultsDir or the union resolver's
// default, the argument position `ask`, `prune` and `wait` name a run dir at, and the refusal for a
// name that holds history under both results roots. Kept apart from the request transport so the
// conflict decision reads on its own.
import { resolve } from "node:path";
import { argsFingerprint, defaultResultsDir, readManifestJson, realRepoToplevel } from "../manifest.mjs";
import { manifestCwd } from "../manifest-top.mjs";
import { resolveRef } from "../registry.mjs";
import { conflictRemedy } from "../worktree.mjs";

// The run dir loadManifest would use: the manifest's own resultsDir, else the default filed
// under its repo, resolved the way loadManifest resolves it. Null when the manifest cannot be
// read or parsed (the engine reports that); any other error propagates. The union resolver may
// return a conflict object instead of a directory, which the caller refuses before routing.
export function runDirOf(rest, cwd, env, parseArgsFlag, { home, heartbeatMs, isSkeleton, resolveDefault = defaultResultsDir }) {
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
  return resolveDefault(resolve(cwd, ref.path), toplevel, argsFingerprint(parseArgsFlag(rest)), { home, heartbeatMs, isSkeleton });
}

// One refusal for a run name that holds history under both sides of a cutover. Neither side may
// be preferred, and the mover refuses this same state, so the way out is to inspect, preserve,
// pick explicitly and reconcile — never `swarm migrate-home` alone. `what` names the pair: the
// results roots, or the WSL service keys.
export function conflictRefusal(conflict, { what = "results roots" } = {}) {
  return [
    `swarm: this run exists under both ${what}:`,
    ...conflict.map((dir) => `  ${dir}`),
    conflictRemedy(conflict),
  ].join("\n");
}

// The position of the run dir that `ask`, `prune` and `wait` name in their arguments, or -1.
export function runDirArgIndex(cmd, rest) {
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
export function namedRunDir(cmd, rest, cwd, env, parseArgsFlag, lookup) {
  if (cmd === "run") return rest[0] === undefined ? undefined : runDirOf(rest, cwd, env, parseArgsFlag, lookup);
  const at = runDirArgIndex(cmd, rest);
  return at === -1 ? undefined : resolve(cwd, rest[at]);
}
