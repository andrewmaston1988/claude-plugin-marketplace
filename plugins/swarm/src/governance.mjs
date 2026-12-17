import { allowedRootsFor } from "./providers.mjs";
import { isUnderRoot } from "./roots.mjs";
import { realRepoToplevel, repoLookup } from "./manifest-leaf-guard.mjs";
import { swarmHome } from "./config.mjs";
import { treeRootFor, treeRootsFor } from "./worktree.mjs";
import { sleepSync } from "./lock-file.mjs";
// From the leaf, not manifest.mjs: importing it from the loader made governance
// and the loader mutually dependent, and the loader's split pulled
// manifest-normalize.mjs into that cycle too.
import { ValidationError } from "./validation-error.mjs";

// An empty roots list denies every cwd, so a provider that has never been given one is
// UNCONFIGURED, not mis-located — naming the empty list it failed against teaches nothing.
// The shipped config.default.json is exactly this case, so the first thing a new install
// sees must be the way out of it rather than a bare denial.
function unconfigured(provider, rootLabel) {
  return `provider '${provider}' has no ${rootLabel} configured, and swarm runs nothing outside its ` +
    `configured roots — so every task is refused. Run /swarm:swarm setup to choose the directory roots ` +
    `swarm may work in, or add ${rootLabel} to ~/.swarm/config.json by hand.`;
}
// The one root test for all three gates (manifest, dispatch, ask). A swarm-made worktree
// sits outside every root: judge it by the repo it was cut from, so each provider's roots
// still bind. That covers the tree wherever it lives — a `treeRoot` outside the swarm home
// is still swarm's own tree, so the repo test still applies there rather than a bare refusal.
// Every tree root the resolver reports counts, not only the configured one: the legacy
// `worktrees/` root and any distro-local legacy root (`SWARM_LEGACY_TREE_ROOTS`) can hold a
// tree a resumed run is still working in, and the gate must not deny it the moment the
// default root moves. `treeRoot` stays readable for an io built before the array existed.
function treeRootsOf(io) {
  const array = Array.isArray(io.treeRoots) ? io.treeRoots : [];
  const single = io.treeRoot ? [io.treeRoot] : [];
  return [...new Set([...array, ...single].filter(Boolean))];
}
export function cwdAllowed(cwd, roots, io) {
  const inRoots = (p) => roots.some((root) => isUnderRoot(p, root));
  if (inRoots(cwd)) return { reason: "allowed" };
  const mine = isUnderRoot(cwd, io.home) || treeRootsOf(io).some((root) => isUnderRoot(cwd, root));
  if (!mine) return { reason: "outside-roots" };
  const lookup = io.repoLookup(cwd);
  if (lookup.failed) return { reason: "lookup-failed", error: lookup.failed };
  return lookup.repo && inRoots(lookup.repo)
    ? { reason: "allowed" }
    : { reason: "outside-roots" };
}

// `treeRoots` rides with the home: both are places swarm itself put a directory, so the
// repo-judgement path above has to recognise a tree under any of them. Omitted, the gate
// refuses every cwd in a tree the operator moved outside the home — which is the whole
// point of allowing `treeRoot` to point elsewhere — and in the pre-upgrade `worktrees/`
// root, which the reader union keeps visible until the mover runs. `treeRoot` is the
// configured root alone, kept for callers that still read the old io shape.
export const defaultGovernanceIo = (cfg, { env = process.env } = {}) => ({
  home: swarmHome(env), treeRoot: treeRootFor(cfg, { env }), treeRoots: treeRootsFor(cfg, { env }),
  repoToplevel: realRepoToplevel, repoLookup,
});

function waitForLookupRetry() {
  sleepSync(1000);
}

function lookupError(label, provider, model, cwd, error) {
  return label + ": git repo lookup failed for provider '" + provider + "' model '" + model + "' at cwd '" + cwd + "' — " + error;
}
// Every provider, Claude included — operator, 2026-09-21: allowedRoots is the single
// statement of where swarm may run anything. The old `claude` early return made the roots
// list a non-Anthropic policy, which left the Claude leaves that do the writing ungated.
export function checkGovernance(provider, model, effCwd, l, cfg, errors, io) {
  // The top-level list is the default; a provider entry narrows it and can never widen it.
  // `roots === undefined` is a provider nobody ever configured — a different refusal from
  // the explicit [] that denies on purpose, and the label names whichever key binds.
  const { roots, deniedBy } = allowedRootsFor(cfg, provider);
  if (roots === undefined) {
    errors.push(`${l}: ${unconfigured(provider, deniedBy)}`);
    return;
  }
  let result = cwdAllowed(effCwd, roots, io);
  if (result.reason === "lookup-failed") {
    waitForLookupRetry();
    result = cwdAllowed(effCwd, roots, io);
  }
  if (result.reason === "lookup-failed") {
    errors.push(lookupError(l, provider, model, effCwd, result.error));
  } else if (result.reason === "outside-roots") {
    const denial = l + ": provider '" + provider + "' model '" + model + "' and its cwd '" + effCwd +
      "' is not under any " + deniedBy + " entry — " +
      (provider === "claude"
        ? "swarm runs nothing outside its configured roots"
        : "blocked by data governance policy (only Anthropic is covered by the data agreement)") +
      ". Configure " + deniedBy + " in ~/.swarm/config.json to permit this provider there.";
    errors.push(denial);
  }
}

export function checkRunRoots(gateIds, cfg, toplevel, errors) {
  // Resolved per seated provider, so a top-level list bounds the run too. The label comes
  // from the provider that actually binds: naming providers.<id>.allowedRoots when the
  // top-level key is the constraint sends the operator to a key with no effect.
  const gate = gateIds.map((id) => ({ id, ...allowedRootsFor(cfg, id) }));
  const gateRoots = [...new Set(gate.flatMap((g) => g.roots || []))];
  if (gateRoots.length && !gateRoots.some((root) => isUnderRoot(toplevel, root))) {
    const labels = [...new Set(gate.map((g) => g.deniedBy))].join(" / ");
    errors.push(
      `swarm: this run's repo '${toplevel}' is not under any allowedRoots entry for the providers it seats ` +
      `(${gateIds.join(", ")}) — dispatch from a repo under ${gateRoots.join(", ")}, or add its root to ` +
      `${labels} in ~/.swarm/config.json`
    );
    throw new ValidationError(errors);
  }
}
