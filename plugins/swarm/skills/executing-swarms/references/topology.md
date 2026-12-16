# Topology field semantics — `after`, `workspace`, `integrate`

Read this when a manifest's width changes more than once: a fan-out feeding a shared step,
private trees seeded from another task's branch, or branches folded back together. The shapes
themselves are in `SKILL.md`; what follows is the field-by-field detail those shapes depend on.

## `{{result:}}` / `{{resultPath:}}` reach only a DIRECT dependency

In a wide graph the task you want is often a grandparent — `migrate-auth-sites` needs the survey, but
its `after` names only `write-helper`. Referencing it anyway fails validation; add the upstream id to
`after` too (`["write-helper", "survey-auth"]`). The extra edge changes no ordering, it declares what the
prompt reads.

## A tree is ALWAYS based on the run's dispatch commit — `integrate` is what seeds it

There is no key for basing one tree on another's branch, and no tree is cut from the repo's
HEAD as it stands when the leaf launches: the run pins one commit per repo when it starts and
every tree in it starts there. A leaf that must start from another task's commits is preceded
by an agentless `integrate` node, which creates the target tree and merges the named branch
into it:

```json
{ "id": "seed-implementation", "after": ["extract"], "integrate": { "into": "implementation", "from": ["extract"] } },
{ "id": "implementation", "after": ["seed-implementation", "review"], "workspace": "implementation",
  "allowedTools": "Read,Grep,Glob,Edit,Write,Bash",
  "prompt": "The reviewer reported: {{result:review}} …" }
```

The seed is where the CODE comes from; `{{result:X}}` is where the INFORMATION comes from. The
seed node names the last task that WRITES, never the reviewer between them — a reviewer holds no
write tools, so it owns no branch to merge.

This is one mechanism instead of two, and it is why the old `isolation.from` guards are gone:
`integrate.from`'s own checks below cover the same failure modes (a non-dependency, a
`when`-gated source, a source that commits nothing), in one place.

## A task only owns a branch if it COMMITS

A leaf that changes no files has its worktree reaped, and `from` naming it fails at runtime with
`cannot resolve base`. `run` rejects the provable case — a source with no write tools at
all. It cannot catch a reviewer holding `Bash` to run a test suite: that reads as write-capable
but still commits nothing. **Judge by what the task DOES, not by its tool list.** If a task
exists to report rather than to change code, it is never a `from` target — and a consolidator
that only reads result files needs no worktree at all.

**An `integrate.from` source is the exception, and needs no care from you.** A leaf you told
"leave it untouched and report it" is allowed to change nothing and still be merged: its branch
survives the sweep even carrying nothing, because a merge needs the REF, not its contents —
`git merge` on an empty branch reports `Already up to date`. So a survey wave where only some
leaves find work to do is a legitimate shape, and the integrate over all of them completes.

Note the asymmetry with a seed node: seeding needs the source's *commits*, so a
source that commits nothing genuinely has nothing to offer. `integrate.from` needs only the
ref. Same word, different requirement.

## Sibling trees do not see each other

Two private trees each carry their common ancestor's work but not each other's. Fold them back
with an **`integrate`** node — agentless like `compute`, so it spends nothing — which merges each
named task's branch into `into`:

```json
{ "id": "join-migrations", "after": ["migrate-auth-sites", "migrate-session-sites"],
  "integrate": { "into": "feat", "from": ["migrate-auth-sites", "migrate-session-sites"] } }
```

Every id in `from` must be a task that WRITES, and for the obvious reason: a
read-only task has no branch to merge. The one exception is a `forEach` parent — see below.

**A conflict is not a failure.** The merge stops at the first conflict: markers stay in the tree,
the node stays `ok`, and the conflicted branch and its paths land in its result as `conflict`.
Pass `{{result:join-migrations}}` to the next leaf and tell it to resolve them — it needs Bash to
commit the resolution, then `git merge --no-edit` each branch the result lists under `pending`, in
order. `merged` names only the branches genuinely in the tree, never the ones the conflict blocked.
Without an integrate node that merge is the next leaf's job.

## Folding a `forEach` fan-out back — `integrate.from` naming the parent

A `forEach` parent named in `from` owns no branch itself — its clones do, and their ids do not
exist at authoring time. `from: ["fix-sites"]` resolves at merge time to every clone that actually
expanded, `fix-sites[0]`…`fix-sites[n-1]`, in index order — the same runtime expansion `forEach` already
performs, applied one step later:

```json
{ "id": "fix-sites", "after": ["find-sites"], "forEach": { "from": "find-sites", "path": "sites", "maxItems": 30 },
  "provider": "ollama", "model": "glm-5.2:cloud", "allowedTools": "Read,Grep,Glob,Edit,Write,Bash", "prompt": "Fix {{item.file}}:{{item.line}}. Commit before you finish." },
{ "id": "join-fixes", "after": ["fix-sites"], "integrate": { "into": "feat", "from": ["fix-sites"] } }
```

Nothing about `integrate` itself changes: the merge is still sequential, and a conflict still leaves
markers with the node `ok` — it stops the merge there, and the clones after it are listed in
`pending`. Everything else follows from that:

- A `maxItems` cap means capped items never became clones — there is nothing of theirs to merge.
- A failed clone is handled exactly as a failed hand-listed source is today.
- An empty `forEach` source resolves to an empty `from` list — the integrate merges nothing and
  completes `ok`.
- The integrate waits for every clone to settle, not just the parent's aggregate, and a
  no-change clone's branch survives `collect()` until the merge — same reasoning as "An
  `integrate.from` source is the exception" above.

`run`'s preview line names the fan-in's cap: `join-fixes ≤ 30 branches (fix-sites forEach)`.

## Worktree names do not carry across manifests

The tree is run-scoped — `<treeRoot>/<project>/<run>/<name>`, the layout the swarm docs/results-and-recovery.md spells
out — so a later manifest naming the same worktree gets a *new* tree, and its branch
`swarm/<name>` already exists, which fails. To put a tree on a specific branch, name it:
`"workspace": "p3", "branch": "swarm/eco-p3"`. The engine refuses to reset a branch carrying
commits HEAD does not have, so a previous run's phases cannot be silently discarded.

## How a verifier link works

Set `"role": "verifier"` on a reporting leaf so `swarm run` enforces the verifier
contract: it cannot hold `Edit`, `Write` or `NotebookEdit`, and it cannot name a `workspace`
that a writer also occupies — including the tree a writer derives from its own id. `Bash` is
allowed for inspecting commits, and a verifier holding it runs in its own private tree; a
read-only one gets no tree and reads the live repo it was pointed at (under WSL mode, a repo the
service cloned into the distro is read through a snapshot cut at its head that carries the
requester's tracked edits and deletions; a new untracked file is absent, so commit it before
dispatch).

A verifier that must start from another task's commits names its OWN tree, seeded exactly as
a writer's is — it is the one `workspace` the contract allows, because no writer names it:

```json
{ "id": "seed-verify-x", "after": ["build"], "integrate": { "into": "verify-x", "from": ["build"] } },
{ "id": "verify-x", "after": ["build", "seed-verify-x"], "workspace": "verify-x", "role": "verifier",
  "allowedTools": "Read,Grep,Glob,Bash", "prompt": "Review the commits on the build branch: …" }
```

`into` is the verifier's workspace and `from` is the task whose commits it must see. List the
seed in `after` too: `run` refuses a verifier that may run before its tree is seeded.
Naming the source's tree (`"workspace": "build"`) is still refused: that is a tree the writer
uses.

A verifier needs no `Write` tool to report, because its findings do not travel
through files:

- **Its output is its return value.** The engine writes every leaf's result to
  `results/<id>.json`; the next link reads it via `{{result:<reviewer-id>}}`. A reviewer never
  needs `Write` to report — it needs `Write` only to *change* things, which is the one thing it
  must not do.
- **It can inspect the chain's commits.** An unseeded verifier's tree is cut from the run's
  pinned dispatch commit, while the repository refs are shared, so `git log` and `git diff`
  can reach the chain's branch; that tree is swept at collect if it remains unchanged. A
  seeded verifier's tree starts from the merged commits instead, and is kept.
- **It never ends the chain's tree.** Collection is deferred to the group's last link, so a
  reviewer changing nothing cannot trigger the empty-tree cleanup that would delete the work its
  successor needs.
- **Giving a verifier edit tools breaks the contract.** `swarm run` refuses `Edit`,
  `Write` and `NotebookEdit` on a task marked `"role": "verifier"`; `Bash` remains allowed
  for reading commits, though it can write outside the worktree. A verifier without the role
  whose id starts `verify-`, `review-` or `judge-` warns when it holds edit tools or shares a
  workspace with a writer.
