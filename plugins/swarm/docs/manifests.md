# Manifests

For anyone writing or reviewing a swarm manifest: how to shape one, what the deterministic
and widening steps do, how models are discovered, and when to use swarm rather than
Workflow. Every field is documented in [manifest fields](../skills/swarm/manifest-fields.md).

## How a manifest runs

A Claude Code session writes a JSON manifest. Swarm sends each task to the provider it names:

- capable Ollama `:cloud` models
- Codex app-server, opt-in
- Cursor Agent, opt-in
- Antigravity CLI models, opt-in
- Claude models, through plain `claude -p`

It runs the dependency graph in the background and condenses the results into a digest.

The widest use is **quality from group-think**: many independent perspectives, redundant
attempts, and judges with different viewpoints, aiming for close to Opus quality from
alternative models at interactive speed. A manifest also works for one delegated leaf, or
for a chain of leaves run in order on one shared branch. The plumbing is the same either way.

In a session, the **swarm** skill does all of this for you:

1. It drafts the manifest.
2. It shows the manifest in an `AskUserQuestion` box. That preview is your approval: every
   model and leaf is visible before anything runs. With `swarm.always` on, it states the
   manifest and runs it.
3. It runs the manifest in the background (`swarm run … --confirm …`).
4. It reads only `digest.md` when the run finishes.

By hand:

```bash
swarm run <plan.json | name> [--args '<json>'] [--resolved]
swarm run <plan.json | name> [--args '<json>'] --confirm <token> [--force | --redo <id,...>]
```

`swarm run` (no `--confirm`) checks ids, dependencies, template refs, governance roots,
effort pairs, context fit, and `forEach`/`when`/`compute` shapes; prints the preview plus a
`confirm:` line; and dispatches nothing. Run it in the foreground and read it whole, never
piped. `--confirm <token>` re-checks and dispatches. Every preview issues a new token; only
the latest confirms. A resume is the same two calls. A finished leaf whose definition
changed is refused — no `--force`/`--redo` past it (`swarm ask` for a wrong answer; a new
`resultsDir` or renamed manifest for a new definition).

**Saved manifests.** A bare name is looked up first in `<cwd>/.swarm/manifests/<name>.json`,
then in `~/.swarm/manifests/`, and swarm always tells you which file it used. `swarm list`
shows the saved manifests.

**Args.** `--args` fills `{{args.*}}` placeholders. `run --resolved` prints the filled-in
document as the approval preview. Each distinct args value gets its own results dir, named
by a fingerprint of the args.

## Example manifest

```json
{
  "resultsDir": null,
  "tasks": [
    {
      "id": "auth",
      "provider": "ollama", "model": "minimax-m3:cloud",
      "prompt": "Your single job: where is session token expiry enforced?\nFile scope: src/auth/**\nReturn your findings as ≤10 bullet points: name, file path, line number, one-line description. No prose. If you cannot find the answer, say so in one line — do not expand scope."
    },
    {
      "id": "session",
      "provider": "ollama", "model": "minimax-m3:cloud",
      "prompt": "Your single job: how are sessions persisted and evicted?\nFile scope: src/session/**\n(same return contract)"
    },
    {
      "id": "verdict",
      "provider": "claude", "model": "claude-sonnet-5",
      "effort": "high",
      "after": ["auth", "session"],
      "prompt": "Read {{resultPath:auth}} and {{resultPath:session}}. Do the expiry and eviction paths agree? Return a verdict with file:line evidence.",
      "mustRead": ["{{resultPath:auth}}", "{{resultPath:session}}"]
    }
  ],
  "digest": {
    "provider": "ollama", "model": "glm-5.2:cloud",
    "instructions": "must_be_sure: the expiry enforcement point. PROVEN/OPEN ledger required."
  }
}
```

## Deterministic steps — forEach / when / compute

Some glue between agent calls never needed a model. These steps handle it without turning
the manifest into a programming language. Every leaf can still be listed at approval time:
`run` prints the worst-case leaf count.

```json
{ "tasks": [
    { "id": "find-sites", "provider": "ollama", "model": "glm-5.2:cloud", "prompt": "…return ONLY JSON: {\"sites\":[…]}" },
    { "id": "dedupe", "after": ["find-sites"], "compute": "unique_by(deps['find-sites'].sites, 'file')" },
    { "id": "fix", "after": ["dedupe"], "forEach": { "from": "dedupe", "path": "", "maxItems": 30 },
      "provider": "ollama", "model": "glm-5.2:cloud", "allowedTools": "Read,Grep,Glob,Edit,Write,Bash", "prompt": "Fix {{item.file}}:{{item.line}}" },
    { "id": "escalate", "after": ["fix", "dedupe"], "when": { "from": "dedupe", "expr": "length(value) > 20" },
      "provider": "claude", "model": "claude-sonnet-5", "prompt": "…{{result:fix}}…" }
  ] }
```

- **`forEach`** copies a template leaf at run time, once for each item in a dependency's
  JSON array. `maxItems` is required, because the cap is what you approve. The copies
  (`fix[0]`, `fix[1]`, …) are full tasks, each with its own result, tokens, retry budget,
  `fallbackModel` and `ask` session. Dependents wait for all of them, and
  `{{result:fix}}` is the array of the copies' outputs. A run that hits the cap reports
  `truncated` loudly, so it isn't mistaken for full coverage.
- **`when`** runs a leaf only if a condition on a dependency's output holds. If it is false,
  the task completes as `skipped` and its dependents still run. The expression must give
  true or false.
- **`compute`** is an expression step that uses no agent and spends no tokens: dedupe,
  filter, count, threshold, flatten. It supports a bounded set of functions (`length`,
  `count`, `filter`, `unique_by`, `flatten`, `min/max/sum`, `contains`) and comparisons,
  with a 500-character cap. It never runs arbitrary code, because manifests may themselves
  be written by a model.

## Widening after a narrow step — `workspace` and `integrate`

Every private tree is cut from the commit the run pinned at dispatch: one `HEAD` per repo,
recorded before anything starts. So a leaf that had to wait on `after` still starts where
the run started, and trees never see each other's commits. A fan-out that follows a shared
step therefore needs two things: a way to start from that step's work, and a way to merge
the results back.

```json
{ "tasks": [
    { "id": "helper", "provider": "ollama", "model": "glm-5.2:cloud", "workspace": "feat",
      "allowedTools": "Read,Grep,Glob,Edit,Write,Bash", "prompt": "…write the helper. Commit before you finish." },

    { "id": "migrate-x", "provider": "ollama", "model": "glm-5.2:cloud", "after": ["helper"],
      "workspace": "migrate-x",
      "allowedTools": "Read,Grep,Glob,Edit,Write,Bash", "prompt": "…Commit before you finish." },
    { "id": "migrate-y", "provider": "ollama", "model": "glm-5.2:cloud", "after": ["helper"],
      "workspace": "migrate-y",
      "allowedTools": "Read,Grep,Glob,Edit,Write,Bash", "prompt": "…Commit before you finish." },

    { "id": "join", "after": ["migrate-x", "migrate-y"],
      "integrate": { "into": "feat", "from": ["migrate-x", "migrate-y"] } },

    { "id": "cleanup", "provider": "ollama", "model": "glm-5.2:cloud", "after": ["join"],
      "workspace": "feat", "prompt": "…resolve {{result:join}}, run the suite. Commit." }
  ] }
```

The run's width goes `1 → 2 → 1`:

1. `helper` writes its commit.
2. `migrate-x` and `migrate-y` run at the same time, in private trees that already hold
   `helper`'s commit.
3. `join` merges both into `feat`.
4. `cleanup` carries on in `feat`.

- **`integrate`** uses no agent, like `compute`, and spends nothing. It merges each named
  task's branch into the `into` worktree, creating that tree if it doesn't exist yet.
- **A conflict is not a failure.**
  - The merge stops at the first conflict and leaves the conflict markers in the tree. The
    node stays `ok`.
  - The conflicted branch and its paths go into the node's result as `conflict`. Pass
    `{{result:join}}` to the next leaf to resolve them. That leaf needs Bash to commit the
    resolution, and then merges each branch listed under `pending`, in order.
  - `merged` names only the branches that are really in the tree. `conflicts` still carries
    the conflicted paths, for older consumers.
  - The one case that is not `ok`: going back into a kept tree that is still mid-merge fails
    the node. The error names the tree and tells you to resolve and commit, or abort, before
    integrating again.

### Merging a `forEach` fan-out back — `integrate.from` naming the parent

"Discover N sites, fix each in its own tree, merge them together" is a `forEach` writing in
worktrees, followed by an `integrate` that names the `forEach` task. Every copy that
actually ran is merged, in index order:

```json
{ "tasks": [
    { "id": "find-sites", "provider": "ollama", "model": "glm-5.2:cloud", "prompt": "…return ONLY JSON: {\"sites\":[…]}" },
    { "id": "fix", "after": ["find-sites"], "forEach": { "from": "find-sites", "path": "sites", "maxItems": 30 },
      "provider": "ollama", "model": "glm-5.2:cloud", "allowedTools": "Read,Grep,Glob,Edit,Write,Bash", "prompt": "Fix {{item.file}}:{{item.line}}. Commit before you finish." },

    { "id": "join", "after": ["fix"], "integrate": { "into": "feat", "from": ["fix"] } }
  ] }
```

The branches belong to `fix[0]`…`fix[n-1]`, not to `fix` itself. `from: ["fix"]` means those
copies' branches, in the same way `{{result:fix}}` means their outputs. A capped or empty
source array, or a failed copy, behaves exactly as it does when you list `from` by hand.
`run`'s preview reuses the `forEach`'s own cap: `join ≤ 30 branches (fix forEach)`.

### Where a leaf runs

The tools a leaf has decide where it runs:

- **`Edit`/`Write`/`Bash`** give it a private worktree, cut from the run's pinned dispatch
  commit, on the branch `swarm/<run>/<id>`.
- **Read-only** leaves read the live repo at their own `cwd`. In WSL mode, a repo the
  service cloned into the distro is read through a snapshot taken at its head that carries
  the requester's tracked edits and deletions; a new untracked file is absent, so commit it
  before dispatch.

Two optional keys change this, and both apply only to writer leaves:

| Key | Effect |
|---|---|
| `workspace` | Every leaf that names it shares **one** tree on one branch, so an ordered chain builds up its work. The members must be fully ordered by `after`. A `forEach` cannot name one. |
| `branch` | A fixed branch name instead of the derived one. This drops the run from the name, so a second run of the manifest uses the first run's kept tree. |

There is no key that starts a tree from another task's commits. Put an `integrate` node
before it instead: the node creates the target tree and merges the named branches in. The
node owns that tree's branch, so its `swarm/<run>/<into>` includes the run name like a
writer's does, and two runs of one manifest that start the same `into` don't collide.

## Model discovery

`swarm models` asks the enabled providers which models can be launched. Each row keeps its
provider name.

- **Ollama.** Swarm combines the curated recommendations with your local tags, adds detail
  for each candidate, and prints the list largest-first:
  `ollama/glm-5.2:cloud — Frontier open model (756B, 1.0M ctx)`.
- **Claude.** Claude models are not listed. Name the full id, with `"provider": "claude"`.
- **Codex.** An enabled Codex provider lists the models your account can see.

When the same model id exists under more than one provider, you must use the label that
includes the provider.

**Removed shorthand names.** `haiku`, `sonnet`, `opus` and `fable` no longer work anywhere;
they are not just refused. They count as unknown models: `run` fails them and lists
that provider's closest catalog ids, so one fix corrects a manifest, a config seat or a
`swarm.always` default that still uses one. Grade rows stored under those names stay as they
are until `swarm scores backfill-realmodel` rewrites them.

**What the list hides.**

- When a newer model of the same line exists, the older one is hidden behind it.
  `swarm models --all` shows the hidden rows.
- A model your account can't use is removed, not marked. Each refresh sends the top cloud
  entries one token each. A 402 rejection removes that row from `~/.swarm/models-cache.json`
  until your account can run it again.

**Refresh.** The list is stored per provider and refreshes without you running anything:

- Claude's entry is rebuilt whenever the catalog it was read from changes.
- Each network provider refreshes every 12 hours.

`run`, `cost`, `grade` and the dashboard's Cost screen all read the stored list
and never wait for a refresh. The dashboard starts a refresh from its own Cost requests.
`swarm models` is the one command that forces a refresh, and it is also how the first run
fills in the network providers. One consequence: a model released between refreshes can't
be launched until the next refresh, or until you run `swarm models`.

## Positioning

- **Workflow** is Claude Code's built-in orchestration: Claude-quality agents scripted in
  JS, inside the harness. Fast, and charged at Claude prices.
- **pipeline** is durable queued throughput that ends in PRs. Huge capacity, but not fast.
- **swarm** is group-think at interactive speed, on capable alternative models.

You can combine them freely: a pipeline dev session or a Workflow plan can use swarm to run
leaves on alternative models.

### Swarm vs Workflow, honestly

A swarm manifest is a **fixed plan you can preview**. Every model and leaf can be listed in
one approval, and it is simple enough for a weak model to write. A Workflow script is
**orchestration written as code** and reviewed as code, with all the power and all the cost
that brings. Neither is better at everything:

| | swarm | Workflow |
|---|---|---|
| ***Parity — either tool does these well*** | | |
| Parallel fan-out — concurrency caps, dependency ordering, pipelining | ✅ | ✅ |
| Per-agent model + effort selection | ✅ | ✅ |
| A private worktree for every write-capable agent | ✅ | ✅ |
| Leaves run foreground-only — a headless session that yields its turn is over, so `run_in_background` is denied inside a leaf | ✅ foreground guard | — |
| Per-repo PreToolUse hook — a repo-owned script sees every tool call inside its leaves and can deny it | ✅ leaf guard | — |
| Full headless Claude Code agents — complete tool roster | ✅ | ✅ |
| Deterministic mid-run steps — fan out over a discovered list, gate, dedupe/count | ✅ `forEach`/`when`/`compute` | ✅ full JS |
| Schema-validated output — corrective retry on mismatch | ✅ `returns` | ✅ `agent({schema})` |
| One-level composition — a reusable sub-pipeline as one node | ✅ `manifest` tasks | ✅ `workflow()` |
| ***Workflow's ground*** | | |
| Zero setup — runs anywhere Claude Code does | ❌ needs a provider endpoint | ✅ |
| Results return in-conversation | ⚠️ files + digest | ✅ |
| Session-connected MCP tools inside agents | ❌ | ✅ |
| Unbounded control flow — loops, budget-reactive spawning, arbitrary JS | ❌ by design | ✅ |
| Custom agent types | ❌ | ✅ |
| ***Swarm's ground*** | | |
| Alternative models — GLM, MiniMax, Kimi, … | ✅ core purpose | ❌ Claude only |
| Data-governance gate — open models deny-by-default outside allow-listed roots | ✅ | — |
| Durable runs — on-disk results, resume from any session | ✅ | ⚠️ same session |
| Interrogation — ask a finished agent a follow-up, its context intact | ✅ `ask` | ❌ |
| Self-healing — backoff retries, declared fallbacks, quota preflight | ✅ | ❌ |
| Live observability — per-agent roster, tokens/cost, hang warnings | ✅ | ⚠️ coarser |
| Web dashboard — live runs, graph and digests on your phone | ✅ `swarm serve` | ❌ |
| Predictive cost consent — estimate at approval, one projection warn, actual-vs-estimate close | ✅ | ❌ reactive only |
| Weak-model authorability — fill-in-the-blanks JSON; validation errors teach | ✅ | ⚠️ JS bar |
| Mechanical citation verification — `{file, line, quote}` returns string-matched against real files before any verifier spawns | ✅ zero tokens | ❌ |
| Transcript-proven read coverage — a leaf proves from its own transcript it read the files/ranges it declared (the `Read` tool, or a codex leaf's own shell dump); codex leaves get capped read-plan part files up front, and coverage re-asks continue while each turn closes lines (first always granted, cap 4). A leaf that engages with none of its inputs fails; partial reads stay ok. A codex multi-file dump past the 40,000-byte output cap is labelled `unverifiable`, never credited | ✅ `mustRead`, zero tokens | ❌ |

Rule of thumb: bounded fan-out is swarm's shape, especially with alternative models
available. That covers sweeps, judge panels, generation, mechanical implementation, and
discover-then-map. Reach for Workflow when the orchestration itself needs unbounded loops,
session MCP tools or budget-driven control flow, or when you simply want zero setup.
