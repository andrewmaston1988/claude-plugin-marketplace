# swarm — alternative-model fan-out engine

A Claude Code session authors a JSON manifest; swarm dispatches each task via the enabled
provider registry — capable Ollama `:cloud` models, opt-in Codex app-server, Cursor Agent and Antigravity CLI models, or Claude
models via plain `claude -p` — runs the dependency graph in the background, and compresses
results through a digest so the session never swallows raw output.

Widest shape: **quality from group-think** — many independent perspectives, redundant
attempts, diverse-lens judging, near-opus quality on alternative models at interactive
speed. But a manifest also works for one delegated leaf, or a phased chain of several
leaves in sequence on one shared branch — the plumbing is the same either way.

## Setup

```bash
/swarm:swarm setup   # writes ~/.swarm/config.json, explains every key, edits what you name
```

The shipped `config.default.json` is overwritten on every plugin update — your own config
is the only durable copy; re-run `swarm config init` after an update to pick up new keys.

The key you must set to arm dispatch at all:

```json
{ "allowedRoots": ["C:/personal-projects"] }
```

One list, every provider — Claude included. `providers.<name>.allowedRoots` still exists, but it
only NARROWS the top-level list (the two are intersected), so a provider entry can never add a
root or widen one.

Provider identity is canonical under `providers`; legacy provider-shaped config is read for
compatibility and does not change the public manifest identity.

**Why (data governance):** your org may have a data agreement with Anthropic but not with
other model providers, so non-Claude dispatch is **deny-by-default** — a task whose
effective `cwd` isn't under a listed root fails validation. With no list configured, nothing
dispatches until `swarm setup` writes one; list only roots cleared to leave for your provider.
Swarm's own leaf worktrees live under `treeRoot` (`~/.swarm/worktrees` by default), outside every
root — a task there is judged by the repo its tree was cut from, so each provider's roots still
bind. Under WSL mode, a cwd inside a service clone or snapshot named by the run's path map is
judged the same way, by its repo's Windows (logical) root.

The shipped keys (`providers.<name>.*`, `concurrency`, `timeoutMs`, `minFreeMemMb`,
`valveFreeMemMb`, `disable1mContext`, `mcp`, `projects`, `heartbeatSecs`, `quietWarnSecs`,
`retry.*`, `quotaPreflight`, `quotaWarnPct`, `quotaCacheSecs`, `quotaPatterns`,
`modelDenylist`, `resultInlineCap`, `treeRoot`, `wsl.*`, `worktreeBranchPrefix`, `notifyCmd`,
`grading.enabled`, `dashboard.*`, `swarm.*`) are documented in `config.default.json` with
their defaults — `setup` walks the ones worth touching. `allowedRoots`,
`providers.<name>.allowedRoots`, `display.money`, `claudePath`, `models`/`modelCache`,
`quotaUsageUrl`, `costWarn`/`costWarnUsd`/`costWarnTokens`, `providers.codex.additionalDirs`
and `providers.codex.appServerArgs` are optional keys with no shipped default; without roots
configured, dispatch is denied, and money is off unless enabled.
Provider CLI auth uses the provider app's sign-in; usage cookies are stored separately. Swarm's
own secret is the WSL service token: `swarm service install` writes it to
`~/.swarm/wsl-token` (Windows home, user-only), and the client and service authenticate with it.
Install keeps an existing token; to rotate it, delete the file and re-run `swarm service install`.
The service re-reads the file on every request, so rotation takes effect on the next request, with no restart.

**Provenance:** every fetched figure (`validate`, `run`, `models`, `ollama-usage`) says
where it came from. A failed live fetch (expired cookie, network, timeout) still shows the
last cached reading, but never bare — every render prefixes a `/!\ Cookie Expired` /
`Network Error` / `Fetch Timed Out` / `No Cookie` banner with an absolute UTC
`last seen` timestamp. `validate` only fails on a *live* exhausted reading; a cached 100%
warns instead, since the window may have since reset. `validate` and `run` refuse a live exhausted `:cloud` seat only
when it has no non-Ollama `fallbackModel`; a seat with one warns and runs on its fallback.

### Per-repo leaf guard (`projects`)

A Claude or Ollama task with no `allowedTools` gets `Read,Grep,Glob,Skill` plus the machine's MCP servers, minus `mcp.off` unless the repo's `projects[].mcp.on` or the task's own `allowedTools` turns one back on; a Codex task gets `Read,Grep,Glob`. An explicit `allowedTools` replaces that default completely (name MCP servers literally, such as `mcp__scout`), and every task with `returns` also gets `StructuredOutput`. `allowedTools` scopes tool *names*, not what a tool is asked to do. `projects` wires a **repo-owned PreToolUse hook** into every
leaf that runs under that repo:

```json
{ "projects": [{ "name": "myrepo", "hooks": { "preToolUse": "python scripts/leaf_guard.py" } }] }
```

Before every tool call the engine runs that command from the leaf's cwd with the ordinary
PreToolUse payload on stdin. **Exit 0 allows, exit 2 denies** (stderr is the reason shown
to the leaf); anything else — another code, a timeout, a spawn failure — also denies,
naming why: the guard fails closed. Use it to fence build/test commands to a serial tail,
block network or `git push`, require an edit marker, or keep a leaf off a secrets path —
anything expressible from the payload is one `if` away.

Matched by the task's repo basename (the repo's MAIN worktree, falling back to cwd;
case-insensitive on Windows); an unmatched repo runs unguarded, interactive sessions never
see it. Each guard is probed once at `validate` with a harmless payload, so a broken script
fails the manifest before any leaf spends. A task opts out with `"leafGuard": false`
only — nothing in `env`/`settings.env` can forge or clear the guard.

### Leaf MCP servers (`mcp`)

A leaf starts every MCP server the machine knows unless the config turns one off, and a server
turned off is never spawned rather than merely hidden: swarm passes it as `deniedMcpServers`
in the leaf's own `--settings`, so `permissions.defaultMode: "bypassPermissions"` cannot bring
it back. One block, the same shape machine-wide and per repo:

```json
{
  "mcp": { "off": ["blender", "plugin:slack-bridge:slack-bridge-remote"] },
  "projects": [
    { "name": "rts-mobile", "mcp": { "on": ["blender"] } }
  ]
}
```

A leaf's off set is `mcp.off`, minus its repo's `projects[].mcp.on`, minus every server its own
`allowedTools` names — `mcp__blender` or any `mcp__blender__*` tool turns `blender` on for that
one leaf, with no config edit. No `mcp` block, or an empty `off`, starts everything: that is the
shipped default. Names are the CLI's own — `blender`, and plugin servers as
`plugin:<plugin>:<server>`.

`swarm mcp list [--json]` prints the roster with today's on/off state and the repos that turn
one back on; `swarm mcp set --off <a,b> [--repo <repo>=<servers>]…` writes the answers and prints
what each repo's leaves start. `/swarm:swarm setup` (Stage 7e) walks both for you. `set` is
authoritative — the flags it is given ARE the new state, so a repo not passed loses its `on`.

**Codex leaves are unaffected** — they load their servers from `~/.codex/config.toml`.

### What a Claude leaf loads

Every Claude and Ollama leaf gets `outputStyle: "default"` (its voice is its prompt and `returns`
schema) and `--exclude-dynamic-system-prompt-sections` (cwd and env move out of the cached
prefix); neither can be switched back by a task's own `settings`. Plugins work like MCP servers:
`plugins.off` in `~/.swarm/config.json` lists plugin ids (`name@marketplace`) leaves do not load,
and `projects[].plugins.on` gives a repo's leaves one back. Swarm passes them as
`enabledPlugins: { "<id>": false }` in the leaf's `--settings`; `validate` prints
`leaf plugins: off <ids>` beside `leaf mcp:`. `swarm plugins list [--json]` and
`swarm plugins set --off <a@m,b@m> [--repo <repo>=<plugins>]…` read and write it, and
`/swarm:swarm setup` (Stage 7f) walks both. `swarm@<marketplace>` is never offered and `set` refuses
it, because the leaf guards are its hooks. A plugin cannot be off while its `plugin:<plugin>:*`
MCP server is on for some repo: `swarm plugins set`, `swarm mcp set` and `validate` refuse it and
name both fixes.

A `role: "verifier"` leaf also loads only the built-in tools it names: `--tools` is its
`allowedTools` (permission patterns reduced to the bare tool name) plus `ToolSearch`, and
`StructuredOutput` with `returns`, and `--disable-slash-commands` unless it lists `Skill`. Writers
keep the full built-in set.

**Requirements:** Node and `claude` on PATH for Claude leaves. Ollama `:cloud` rows need a
recent Ollama with `/api/experimental/model-recommendations` (~v0.23+); Codex rows are opt-in
and need the configured `codex` app-server command. Cursor is opt-in under `providers.cursor.enabled`; its Agent CLI must be installed and signed in. Writer leaves need `Shell(git)` in `permissions.allow` in `~/.cursor/cli-config.json` (swarm never passes `--force`). See [setup](skills/swarm/references/setup.md) for its catalog and usage cookie. Cursor leaves always require a worktree and reject unsupported settings, effort, context windows and narrower write roots; see [manifest fields](skills/swarm/manifest-fields.md). Antigravity is opt-in under `providers.antigravity.enabled`; install the `agy` CLI and run `agy` once to sign in. Discovery seats the 11 first-party Gemini 4 ids (`gemini-4-{neon,carbon,hydrogen}-{low,medium,high,xhigh}`), every leaf runs under `--sandbox --disable-slash-commands` in a scheduler worktree, and usage reads natively via `agy usage --json` (5h + weekly Gemini pool; no cookie). Ambient Antigravity MCP servers and workspace rules still load (overlapping `mcp.off` entries are refused).

## Install

`/swarm:swarm setup` (Stage 0) installs the `swarm` command for you — do this. Manually:
`swarm install` writes `~/.local/bin/swarm-resolver.mjs`, `swarm`, and `swarm.cmd`
(`~/.local/bin` must be on PATH); idempotent, re-run after a plugin update.

<!-- swarm-bootstrap-exception: the only sanctioned engine-path instruction in the tree -->
Working in a clone of this marketplace, run instead: `node plugins/swarm/scripts/swarm.mjs install`.

### Codex

Swarm installs into Codex from this same tree — one shared `skills/`, `src/` and `bin/`,
with `.codex-plugin/plugin.json` as the only extra manifest.

```bash
codex plugin marketplace add <path to this repo>
codex plugin add swarm@andrewmaston1988-claude-plugins
```

The marketplace name is shared with the Claude install deliberately, so `swarm@<marketplace>`
is one identity on both hosts and `swarm install` resolves either. Codex has no registry
file, so the resolver reads `~/.codex/config.toml` for the enabling entry and resolves the
newest enabled install itself. `SWARM_PLUGIN_REGISTRY` still names a Claude-shaped registry,
and setting it suppresses the Codex lookup.

**Codex runs swarm hooks after they are trusted.** `.codex-plugin/plugin.json` names the same
`hooks/hooks.json` Claude loads. Codex asks you to trust a plugin's hooks once, in an
interactive session; headless `codex exec` — every Codex leaf — silently skips untrusted hooks,
so trust them before dispatching Codex leaves and they inherit it. The session-start notice,
`dispatch-gate`, `foreground-guard`, `leaf-guard`, `grade-nudge`, `prune-nudge` and
`port-nudge` then run on both hosts. Codex has no `PostToolUseFailure` event, so a failed shell
call is measured only through `PostToolUse` there. Codex tasks accept `settings` with only an
`env` key: per-leaf env vars reach the Codex process, and any other settings key is refused by
name. Codex writer leaves are confined to their own worktree plus `outputDir` by the same leaf
write guard Claude writers get; on Codex, `hooks/hooks.json` runs `leaf-write-guard.mjs` for
`apply_patch`, reading those roots from `SWARM_WRITE_GUARD_ROOTS`. The guard runs only after
the operator has trusted swarm's hooks in an interactive Codex session. Shell writes stay
unguarded on both hosts. Codex has no `Skill` tool: reading a swarm `SKILL.md` through the
shell is the invocation the dispatch gate counts. It has no `run_in_background` either, so the
gate lets a Codex host dispatch in the foreground.

## WSL mode

With a `wsl` block in `~/.swarm/config.json`, Windows callers send the run-side commands to a
service inside a WSL distro. Leaves run in the distro, and their clones and trees go on its
ext4. Cursor seats are refused under WSL mode, because its runner works only on Windows; dispatch them
with `"host": "windows"` on the manifest. No `wsl` block and swarm behaves exactly as before.

```json
"wsl": { "distro": "my-distro" }
```

All keys beyond `distro` are optional. `port` defaults to 7332, `cloneRoot` to `~/code` and
`treeRoot` to `~/.swarm/worktrees` — Linux paths inside the distro. `overrides` may set only
`projects`, `notifyCmd`, `claudePath` and `mcp`, for the distro's own commands and paths:

```json
"wsl": { "distro": "my-distro", "overrides": { "notifyCmd": null } }
```

`allowedRoots` is never overridable, so governance stays one list.

**Prerequisites in the distro:** systemd, Node 22 or later (nvm's, or `node` on the login PATH), git, and Claude Code signed in. A swarm
plugin installed in the distro's own Claude is fine: service leaves load the service's copy by the
same name, which shadows it. Ollama and Codex leaves need their own install there; `validate` refuses a
manifest that seats a provider the distro cannot run.

```bash
swarm service install    # token, systemd user unit, linger, plugin copy, distro shim
swarm service start | stop | restart | status
swarm service doctor     # exits 1 when any check fails
```

`install` writes the token to `~/.swarm/wsl-token` (Windows home, user-only, never printed), copies
the plugin into the distro, then writes the systemd user unit `swarm-service` and the distro shim
`~/.local/bin/swarm-service` (not `swarm`, which a natively installed swarm keeps), and enables linger. When that needs a password, it prints the
`sudo loginctl enable-linger <user>` command to run in the distro and copies it to the clipboard.

**What forwards.** `validate`, `run`, `ask`, `prune`, `models`, `quota`, `usage`, `mcp` and `plugins` go to the
service, except `mcp set` and `plugins set`, which edit the Windows config. `status`, `wait`, `stop`, the dashboard and everything else stay on Windows. An
unreachable service is an error that names the fix. Swarm never falls back to Windows silently.

**Where a run lives.** A run resumes where it started: a Windows-started run stays on Windows, a
WSL-started run stays in WSL. A `host` that contradicts the run is refused. The way out is a new
`resultsDir`. `wsl --shutdown` stops the service and every
live engine; re-run the same manifest once the service is back.

**`doctor` checks**, by the names it prints: `unit-active`, `linger`, `port-from-windows`, `token`,
`node-22`, `git`, `claude-signed-in`, `provider-<id>` (each enabled
non-Claude provider), `plugin-copy-version`, `agy-plugin-in-distro` (when Antigravity is enabled), `clone-root-ext4`, `tree-root-ext4`, `mount-root`,
`overrides-resolve`.

**Per-run host.** A top-level manifest key, `"host": "windows"` or `"wsl"`. Absent, the config
decides. `"windows"` runs the engine on Windows even with WSL mode on, for a run with leaves that
need Windows-only tools (MSBuild, PowerShell 5.1, a Windows-only MCP server). A distro session refuses it with `dispatch this manifest from a Windows session`.
`"wsl"` on a machine with no `wsl.distro` is refused, naming the fix. Child manifests may not set
`host`. `validate` prints `host: <value> (manifest)` when it is set.

## Usage

```bash
swarm service install | start | stop | restart | status | doctor  # WSL service; see WSL mode. [wsl] below = forwarded to it when `wsl` is set
swarm models [--all]       # discover launchable rows from enabled providers — run first [wsl]
swarm list                # saved manifests (<cwd>/.swarm/manifests + ~/.swarm/manifests)
swarm validate <plan.json | name> [--args '<json>'] [--resolved]  # lint ids, deps, template refs, governance roots, effort pairs, context fit, forEach/when/compute shapes + expressions [wsl]
swarm run <plan.json | name> [--args '<json>'] [--force]    # execute; designed for Bash run_in_background. Refuses unless `validate` passed on the same bytes + args (markers in ~/.swarm/validated/) [wsl]
swarm status <resultsDir> [--watch [--interval <secs>]]  # progress view; --mine lists this session's kept runs
swarm status --mine       # list this session's finished runs still holding kept worktrees
swarm wait <resultsDir> [--timeout <secs>]  # wait for settlement (exit 0 clean, 1 leaf not ok, 2 engine died, 3 timed out)
swarm stop <resultsDir>    # cooperatively stop a live engine; reaps every process its leaves started
swarm prune <resultsDir> [--dry-run] [--discard-unlanded]  # destroy kept trees and branches [wsl]
swarm compact <path> [--dry-run]  # strip inline image bytes from leaf transcripts
swarm mcp list [--json]    # list leaf MCP servers and off/on state [wsl]
swarm mcp set --off <a,b> [--repo <repo>=<servers>]…  # set leaf MCP configuration
swarm plugins list [--json]  # list installed plugins and off/on state for leaves [wsl]
swarm plugins set --off <a@m,b@m> [--repo <repo>=<plugins>]…  # set leaf plugin configuration
swarm ask <resultsDir> <leaf-id> "follow-up?" [--model <m>]   # interrogate a finished leaf [wsl]
swarm report <resultsDir>   # render the run's digest.md/report.md → digest.html/report.html (backfill for old runs)
swarm quota                # Anthropic plus cached cloud-provider utilization [wsl]
swarm usage [--provider X] # live usage from enabled provider capabilities [wsl]
swarm ollama-usage [--cookie '<value>']  # ollama.com session/weekly usage — see below
swarm grade --init <resultsDir>   # write grades.json — one skeleton row per model leaf, no model names on it
swarm grade --file <grades.json>  # validate the filled batch and append it to the score store
swarm grade --waive <resultsDir> --reason "<text>"  # excuse a run from grading
swarm perf [--aspect X] [--model Y] [--domain D] [--overall]   # aspect x model table with sample counts
swarm scores backfill-realmodel [--dry-run]  # rewrite alias-named score rows from transcripts
swarm cost                 # list costs per provider
swarm refresh-prices [--dry-run]  # refresh published provider price tables
swarm serve [--daemon]     # start the phone dashboard
swarm config init          # write shipped config keys, preserving existing values
swarm statusline install   # install the self-resolving statusline shim
swarm install              # install the swarm command on PATH
```

A bare name resolves through the manifest registry (`<cwd>/.swarm/manifests/<name>.json`,
then `~/.swarm/manifests/`; the resolution is always announced). `--args` fills
`{{args.*}}` placeholders — `validate --resolved` prints the substituted document as the
approval preview; each distinct args value gets its own fingerprinted results dir.

In a session, the **swarm** skill drives this end-to-end: drafts the manifest, shows it in
an `AskUserQuestion` box (the preview is the approval — every model and leaf visible
before anything runs; with `swarm.always`, states it and runs), runs in the background,
and reads only `digest.md` when the run completes.

## Positioning

- **Workflow** — Claude Code's built-in orchestration: Claude-quality agents scripted in JS, inside the harness. Fast, Claude-priced.
- **pipeline** — durable queued throughput ending in PRs. Huge capacity, not fast.
- **swarm** — interactive-speed group-think on capable alternative models.

Compose freely — a pipeline dev session or a Workflow plan may use swarm as its
alternative-model leaf executor.

### Swarm vs Workflow, honestly

A swarm manifest is a **static, previewable plan** — every model and leaf enumerable in
one approval, simple enough for a weak model to author. A Workflow script is **imperative
orchestration** reviewed as code, with the full power and full cost that implies. Neither
dominates:

| | swarm | Workflow |
|---|---|---|
| ***Parity — either tool does these well*** | | |
| Parallel fan-out — concurrency caps, dependency ordering, pipelining | ✅ | ✅ |
| Per-agent model + effort selection | ✅ | ✅ |
| A private worktree for every write-capable agent | ✅ | ✅ |
| Leaves run foreground-only — a headless session that yields its turn is over, so `run_in_background` is denied inside a leaf | ✅ `hooks/foreground-guard.mjs` | — |
| Per-repo PreToolUse hook — a repo-owned script sees every tool call inside its leaves and can deny it | ✅ `hooks/leaf-guard.mjs` | — |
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

Rule of thumb: bounded fan-out — sweeps, judge panels, generation, mechanical
implementation, discover-then-map — is swarm's shape, especially with alternative models
armed. Reach for Workflow when the orchestration itself needs unbounded loops, session MCP
tools, budget-driven control flow, or you simply want zero setup.

## Model discovery

`models` asks the enabled provider registry for launchable rows and keeps the provider identity
on every row. The Ollama adapter unions the curated recommendations endpoint with `/api/tags`,
enriches candidates through `/api/show`, and prints the roster largest-first —
`ollama/glm-5.2:cloud — Frontier open model (756B, 1.0M ctx)`. Claude models are not listed; name the full id with `"provider": "claude"`. The shorthand names `haiku`, `sonnet`, `opus` and `fable` are removed everywhere, not just refused: they are unknown models, and `validate` fails them and lists that provider's nearest catalog ids, so one round-trip fixes a manifest, config seat or `swarm.always` default that still uses one. Grade rows stored under those names stay as they are until `swarm scores backfill-realmodel` rewrites them. An enabled Codex adapter discovers its account-visible models
through app-server `model/list`. When the same model id exists under multiple providers, the
provider-qualified label is required.

An entry superseded by a strictly-newer same-lineage sibling is hidden behind it
(`swarm models --all` shows the hidden rows). Entitlement is handled by removal, not
annotation: each refresh probes the top cloud entries with one token each, and a 402
rejection removes that row from `~/.swarm/models-cache.json` until the account can run it
again.

The roster banks itself per provider and renews without a command: Claude's entry is rebuilt
whenever the catalog it was read from changes, and each network provider every 12 hours. Every
caller — `validate`, `run`, `cost`, `grade` and the dashboard's Cost screen — reads whatever is
already banked and never waits on a probe; the dashboard fires a renewal off its own Cost
requests. `swarm models` is the one command that forces it, which is also how the first run
populates the network providers. One consequence worth knowing: a model released between
renewals is not launchable until the next one, or until you run `swarm models`.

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

Glue logic between agent calls that never needed an LLM, without making the manifest a
programming language. Every leaf stays enumerable at approval time — `validate` prints the
worst-case leaf count.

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

- **`forEach`** clones a template leaf at runtime over a dependency's JSON array. `maxItems`
  is required — the cap is the approval. Clones (`fix[0]`, `fix[1]`, …) are full tasks —
  own result, tokens, retry budget, `fallbackModel`, `ask` session; dependents wait for all
  of them (`{{result:fix}}` = array of clone outputs). A capped run reports `truncated`
  loudly rather than reading as full coverage.
- **`when`** gates a leaf on a dependency's output — false completes the task `skipped`
  (dependents still run); the expression must yield true/false.
- **`compute`** is an agentless expression step (dedupe/filter/count/threshold/flatten) —
  zero tokens, a hand-rolled bounded evaluator (`length`, `count`, `filter`, `unique_by`,
  `flatten`, `min/max/sum`, `contains`, comparisons, 500-char cap) rather than `eval`,
  since manifests may themselves be model-authored.

## Widening after a narrow step — `workspace` and `integrate`

Private trees are cut from the commit the run pinned at dispatch — one `git rev-parse HEAD`
per repo, before anything launches, so a leaf that had to wait on `after` still starts where
the run started — and they never see each other's commits. So a fan-out that follows a shared
step needs a way to start from that step's work and a way to fold results back:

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

Width goes `1 → 2 → 1`: `migrate-x`/`migrate-y` run concurrently in private trees already
holding `helper`'s commit, then `join` merges both into `feat`, and `cleanup` carries on.

- **`integrate`** is an agentless node like `compute` — spends nothing. Merges each named
  task's branch into the `into` worktree, creating that tree if not yet reached.
- **A conflict is not a failure.** The merge stops at the first conflict with markers left in the
  tree, the node stays `ok`, and the conflicted branch and its paths land in its result as
  `conflict` — pass `{{result:join}}` to the next leaf to resolve them. It needs Bash to commit the
  resolution, then merges each branch listed under `pending`, in order. `merged` names only the
  branches genuinely in the tree, and `conflicts` still carries the conflicted paths for older
  consumers. The one exception to `ok`: re-entering a kept tree that is still mid-merge fails the
  node, naming the tree and telling you to resolve and commit, or abort, before integrating again.

### Folding a `forEach` fan-out back — `integrate.from` naming the parent

"Discover N sites, fix each in its own tree, fold together" is `forEach` writing in
worktrees, then `integrate` naming the `forEach` task — every clone that actually expanded
merges, in index order:

```json
{ "tasks": [
    { "id": "find-sites", "provider": "ollama", "model": "glm-5.2:cloud", "prompt": "…return ONLY JSON: {\"sites\":[…]}" },
    { "id": "fix", "after": ["find-sites"], "forEach": { "from": "find-sites", "path": "sites", "maxItems": 30 },
      "provider": "ollama", "model": "glm-5.2:cloud", "allowedTools": "Read,Grep,Glob,Edit,Write,Bash", "prompt": "Fix {{item.file}}:{{item.line}}. Commit before you finish." },

    { "id": "join", "after": ["fix"], "integrate": { "into": "feat", "from": ["fix"] } }
  ] }
```

`fix[0]`…`fix[n-1]` own the branches, not `fix` itself — `from: ["fix"]` resolves to those
clone branches, the same way `{{result:fix}}` resolves to their outputs. A capped or empty
source array, or a failed clone, behave exactly as they do for a hand-listed `from`.
`validate`'s preview reuses the `forEach`'s own cap: `join ≤ 30 branches (fix forEach)`.

## Results layout

```
<resultsDir>/                # RESULTS ONLY — default ~/.swarm/runs/<encoded-repo-toplevel>/<stem>-<n>/,
                             # outside the repo; a run's leaf trees live under `treeRoot` instead
  manifest.json              # the effective plan at dispatch (args substituted) — runs record their own intent
  results/<id>.json          # { id, model, ok, exit, durationMs, tokens?, costUsd?, numTurns?, sessionId?, prompt?, cwd, allowedTools, output, outputJson?, citations?, worktree? }
  results/<id>.log           # the leaf's stream minus per-token thinking_tokens progress events and inline image
                             # bytes — tail one leaf's tool calls live
  digest.md                  # when a digest block is present — read this, not the raw results
  digest.html                # the run's own readable pages, rendered by the engine as the
  report.html                # run finishes (report.html in report mode); phone-friendly
  summary.json               # { started, finished, tasks: [...], blocked: [], worktreesKept: [], totalTokens }
  bases.json                 # { "<repo checkout>": "<commit>" } — the dispatch commit every tree
                              # in this run was cut from; reused on resume, recaptured by --force
  run.log                    # JSONL — state changes, live token ticks, run-start roster — tailable mid-run
                              # also carries a `session` event ({ id, sessionId }) the moment each
                              # leaf's stream names it, before the leaf settles — a crashed engine
                              # still has every session id on disk for resume to fall back to
  trees/<name>.json          # { name, path, branch, repo, state } — the run's own record of where it
                              # put that tree; written before `worktree add` ("creating"), rewritten
                              # after ("ready")
  wsl.json                   # WSL-mode runs only — { pathMap, pushed, failures, host }: the run's path map,
                              # the branches it pushed back, push failures, and the host
```

The append-only taken-port log lives outside the run dir at
`~/.swarm/taken/<encoded-repo-toplevel>.jsonl`; when it grows past 1 MB, the previous
log rotates to `.jsonl.1`. Prune uses those records only as evidence that a lane was taken
into a branch and later landed on the default branch.

**Trees are scratch and live outside the run dir.** A writer's tree goes to
`<treeRoot>/<encoded-repo-toplevel>/<run>/<name>` — `treeRoot` from config, default
`~/.swarm/worktrees` — so a run dir holds results and these records alone (plus `wsl.json` in WSL-mode runs), and deleting the
scratch root can never lose history. `trees/<name>.json` is what resolves that tree: the
resolver reads the record first, then a legacy `<run>/wt-<name>` git still has registered, then
that formula. Pre-upgrade runs keep their trees in the run dir until pruned.

**A leaf's tree follows from its tools.** `Edit`/`Write`/`Bash` ⇒ a private worktree cut from
the run's pinned dispatch commit, on the run-scoped branch `swarm/<run>/<id>`; read-only ⇒ the
live repo at the leaf's own `cwd` (under WSL mode, a repo the service cloned into the distro is
read through a snapshot cut at its head that carries the requester's uncommitted edits). Two
optional keys refine it, both writer-only:

| Key | Effect |
|---|---|
| `workspace` | Every leaf naming it meets in **one** tree on one branch, so an ordered chain accumulates. Members must be totally ordered by `after`; `forEach` cannot name one. |
| `branch` | A stable branch name instead of the derived one — which opts out of run scoping, so a second run of the manifest meets the first's kept tree. |

To start a tree from another task's commits, put an `integrate` node before it: the node creates
the target tree and merges the named branches in. There is no key for it. The node owns that
tree's branch, so its `swarm/<run>/<into>` is run-scoped like a writer's — two runs of one
manifest seeding the same `into` no longer collide.

`worktreesKept` in `summary.json` carries one entry per shared group. A branch counts as landed
when destroying it loses nothing: some ref outside `swarm/` still contains its tip, or merging it
into the default branch or the live checkout changes no file at the base's tip or in the newest 20
first-parent commits that touched the branch's files — which covers squash, rebase and traditional
merges alike; telling a squash apart needs git 2.38 or later, and below that only reachability and
patch matching answer. When the engine reuses or resets one of its own worktrees, a branch that
has not landed is never force-reset — it refuses rather than lose the work. `swarm prune <resultsDir>` deletes at once — run `--dry-run` to preview. It is
not the reset path: it removes each kept tree with its branch, plus every branch of the run
that no tree holds, all with `git branch -D` — a branch a task named explicitly goes only
with its tree. Push under a name outside `swarm/`, or merge, before pruning. It never destroys results. There is no
detach option; push a branch under a name outside `swarm/` to preserve its remote copy, because
`origin/swarm/…` is never a landing place. It refuses a live run. Work that has not landed is
kept and named, not refused: every row with unlanded commits or uncommitted changes stays, named on
stderr with its counts, and the command exits 1; a later prune takes the rest once its work
lands. `--dry-run` previews which rows would go and which would stay and removes nothing;
`--discard-unlanded` destroys the blocked work too, whether or not the branch landed. A
removal git refuses because a killed git left a `<x>.lock` behind — a `packed-refs.lock`, say
— is diagnosed from git's own refusal: prune names the lock with its size and age and whether
a git process is running on this host, and never removes the file itself. An empty lock over a
minute old with no local git is a stalled writer's leftover, but the probe sees this host only,
so confirm every writer has stopped before removing the lock and pruning again. A kept tree
locked with git's own `initializing` reason — what a killed `worktree add` leaves — is removed
with the double force that overriding it takes. Any other lock, and any lock prune could not
read, keeps the tree: the failure names the lock's reason and prints the
`git worktree unlock "<path>"` that frees it, for the operator to decide. A kept
tree whose directory lost its `.git` link — a prune that failed part-way can leave one — is
measured by its branch in the repo the run recorded, never by the repo enclosing that directory.
An empty leftover is cleared with the row in execute, and `--dry-run` says `would clear` and
removes nothing; a leftover still holding entries is held back and named for removal by hand,
even under `--discard-unlanded`, because git cannot say whose bytes those are. A lane
ported into a non-default branch also counts as landed once that branch's work is proved on the
default branch, even if later review edits rewrote the lane's lines; a pushed but unmerged branch
does not count. `swarm status --mine`
lists this session's finished runs still
holding worktrees. The dispatching session takes what it needs from each finished run only after its work has landed (merged) or been taken (pushed or merged into your branch), then
prunes it with `swarm prune`; it does not ask the operator. Each kept row is named with why:
work landed nowhere it can see (including a detached HEAD), uncommitted changes, or a
measurement git could not make. Land, take or commit that work before retrying, and never pass
`--discard-unlanded` without the operator deciding the work can be lost. The per-turn nudge hook
(Claude: `UserPromptSubmit`; Codex: `Stop`) names each finished
run once, in one line counting this session's worktrees and other sessions'. The port nudge
(`PostToolUse` and `PostToolUseFailure`, on `Bash` and `PowerShell`) fires straight after any
command that can move HEAD and names a finished run only when every branch is landed and every
tree clean under the same check — this session's runs, plus any run whose branch a command named.
It measures from the porting checkout's HEAD, so a cherry-pick or replay onto a feature branch
counts while the proof is still there, and it prints the `cd "<porting checkout>" && …` form
because `swarm prune` takes that same base from its own cwd. A porting checkout on a detached
HEAD or on a `swarm/` branch is never a base, and a run that is only partly landed says nothing.
The setting `"swarm": { "pruneNudge": false }` silences both nudges.

Leaves dispatch with `--output-format stream-json`; a provider that emits plain text
instead degrades gracefully (raw stdout becomes `output`, token columns stay empty).

Stdout repaints a roster snapshot on every state change and heartbeat (`heartbeatSecs`, default
15): glyph, id, model, duration, work tokens, plus a counts footer. Every token headline —
roster, footer, `tokens:` line, `swarm ask`, dashboard, status bar — is work tokens (input +
output + cache writes). Cache reads are never a headline: a re-read prompt prefix grows with
turns × context, not with the work done. They show only as a labelled `cache read` breakdown
(the `tokens:` line, `swarm ask`, the dashboard's leaf panel). Beside the work tokens each leaf
is priced in its own unit, and units are never summed: a `:cloud` leaf as `% of week` (its
requests × the meter's points per request), and only with `display.money: true` a dollar figure
— `$` when billed on a real key (the closing `tokens:` line only; the roster and dashboard read
`run.log`, which carries no bill, so they show it as `≈$… api-eq`), `≈$… api-eq` when a
rate-card estimate, never a subscription charge. With no `display.money` no `$` appears
anywhere. Running rows show the leaf's latest tool call; a leaf silent past `quietWarnSecs`
(default 60) shows `⚠ quiet Ns` instead. Failed tasks block their dependents; independent
branches continue; re-`run` resumes (`ok` work skipped, `rate-limited` retries). A Claude
runner that exhausts StructuredOutput retries records the leaf as `failed`, with no in-run
retry and no `fallbackModel` switch. A results dir is owned by one engine: `run` and `ask`
claim it (`engine.lock`) before starting, so a second engine — even `--force` — is refused
rather than double-driving the same leaf. The claim goes when the engine exits, `stop`
included; an engine that crashes leaves its claim behind and the next `run` clears it (owner
pid dead *and* heartbeat stale) with no manual step. `swarm stop <resultsDir>` ends a live
engine first. A stop, a timeout, the low-memory valve and a run's end each reap every process a
leaf started, orphans of an exited shell included, so the run's worktrees prune cleanly; each leaf's
pid and lifetime are in `run.log` (`leaf-spawn`, `leaf-settle`), so a stop of a dead engine reaps
them too. On Windows each heartbeat takes one background process listing and logs a leaf's new
descendants as `leaf-tree`; the reap kills the leaf, its live descendants, and the processes
`leaf-tree` recorded (creation time must still match, so a recycled pid is spared). Every leaf
also carries `SWARM_LEAF=1` and a `CORRELATION_ID` (`swarm:<run id>:<task id>` unless the caller
set one), which its descendants inherit; the reap reads that environment from each process born in
the leaf's window and kills one that carries both, so a Git Bash `node … &` the sampler never saw
still dies. A process whose environment cannot be read, or a leaf that scrubs its environment, is
left to the lineage rules. An orphan with neither a record nor the marker is left alone. A leaf's window is bounded: its settle, else its engine epoch's
end, else the last heartbeat plus two; a run end records `leaf-settle` for each leaf it reaps. If
the process listing fails the reap falls back to killing the leaf process only and says which
leaves' descendants may remain. A claim whose recorded pid reads alive but is not a swarm engine — a recycled
pid — is never cleared automatically; delete `<resultsDir>/engine.lock` with no engine running.

The lock line is `<iso> <pid> <host>`, where host is `win32:<hostname>` or `wsl:<distro>`. An owner
on this host is judged by its pid and heartbeat as above. An owner on another host is never
pid-probed, since a pid means nothing across the Windows/WSL boundary: it is stale only when both
its heartbeat (when one exists) and its lock are older than the liveness bound, 3 × `heartbeatSecs`.

`status <resultsDir>` renders the same roster read-only (`--watch` for live repaint). Past
that same staleness window it relabels every `running`/`retrying` row `interrupted` and
adds `⚠ engine dead — no heartbeat since <iso>` — a crashed engine reads as dead, not quiet.

## Transcripts hold no image bytes

A vision leaf reads images, and every image it reads would otherwise land in
`results/<id>.log` as a base64 block — the bulk of a vision run's disk use. The line
filter rewrites each block as it is written: the block, its position and its media type
stay, and `data` becomes `"[stripped]"` beside the decoded `bytes` and `sha256`, so the
image can still be matched back to its file. A `data:image/…;base64,` string is stubbed
the same way, at any depth. The Read tool returns the image a second time in its own
`tool_use_result.file.base64`, keeping `type`, `originalSize` and `dimensions`; that copy
is stubbed with the same `bytes` and `sha256` fields. Nothing that reads a transcript
wants the bytes — coverage reads the Read calls, grading reads the model's words — and a
codex `aggregated_output`
is left verbatim because coverage measures its lines. A line with nothing to strip, or
one that does not parse, is written back exactly as it arrived.

`swarm compact <path> [--dry-run]` applies the same per-line rule to transcripts already
on disk. The path is a results dir, a run dir or a whole runs root; files are found by
shape (`<run>/results/<id>.log`, plain or `.log.gz`, never `*.ask.log`) at any depth.
Each file is rewritten through a `.tmp` sibling and renamed, so a torn write can never
leave half a transcript, and a run the shared liveness rule reports alive is skipped and
named. A `.log.gz` becomes a plain stripped `.log` and the `.gz` goes only once the rename
lands; one with a sibling `.log` is skipped, because a resumed run wrote the newer one.
`--dry-run` prints the before and after bytes and writes nothing. It removes disk use,
never spend: an image already sent to a model was billed as tokens.

## Interrogating a leaf

Every leaf's Claude Code session id is captured in its result JSON. `ask` resumes that
session with a follow-up — the leaf already holds its context, so a drill-down costs one
turn instead of a re-run:

```bash
swarm ask <resultsDir> census-edges "show the exact preload line you cited"
```

Runs through the same engine as `run` — same `run.log`, heartbeat, live-engine guard — so
it shows on `status`/dashboard as that leaf running again. Uses the leaf's own model, cwd,
and tool allowlist; `--model <m>` re-asks on a different model (same governance gate).
Leaves in a since-removed worktree can't be resumed. A failed ask is recorded in `asks[]`,
never demotes the leaf's accepted result.

## Self-healing runs

Transient failures recover in-run; temporal ones fail fast with the recovery named:

- **Rate limits** retry with exponential backoff (`retry.rateLimited`, default 2 attempts,
  `retry.backoffMs` 30s) — the slot frees during the wait. Spawn errors get one quick
  retry. Timeouts never auto-retry (rescope and resume instead). A leaf settles within 2 s of its
  process exiting, and within a few seconds of its timeout firing, even if a process it started still holds its output
  open.
- **`fallbackModel`** (per task) is the only substitution the engine ever makes — validated
  against `allowedRoots` like any dispatch target. Quota switches to it immediately; rate
  limits switch after retries exhaust. Logged (`↯ fallback → glm-5.2:cloud`).
- **Quota (`⏳`) is distinct from rate limits** — temporal (hours), so instead of retrying
  the run parses the reset time. The first leaf to hit its provider's wall pre-emptively
  marks every still-pending undefended leaf in that same scope `quota` — any provider
  (Anthropic, Ollama, Codex), and on Claude only the model family the transcript names.
  A provider's meter wording counts only on its own leaves, so a leaf quoting another
  provider's message cannot start a sweep. Re-running after reset skips `ok` work.
- **Quota preflight**: with Claude leaves present, the engine queries Anthropic's usage
  endpoint first (free, local credentials, cached `quotaCacheSecs`). Exhausted quota with
  undefended leaves aborts before dispatch; ≥`quotaWarnPct` (80) warns and proceeds. A **stale**
  reading — the last good one, past its cache TTL because a refresh failed or the endpoint's
  own `Retry-After` hold is armed — warns and proceeds too (naming the hold's end and that
  there is nothing to fix, when a hold is armed): it is the last number anyone saw, not
  evidence the account is out; the Codex and Antigravity preflights treat stale exhausted readings the same
  way. Best-effort — any endpoint failure
  and the run proceeds. `"quotaPreflight": false` skips every provider's usage preflight,
  including Codex and Antigravity.
- **Memory pressure parks, it doesn't fail.** Below `minFreeMemMb` (2048) a pending leaf
  waits (`retrying`, unlimited); below `valveFreeMemMb` (1024) with >1 leaf running, the
  engine stops its own newest leaf (classified `memory`, not a failure). Both redrive once
  memory clears — not on a timer, so a fully parked run still exits cleanly if memory never
  recovers. An engine with nothing else running still starts one leaf — degrades to serial
  rather than stalling.

`swarm quota` reports Anthropic utilization, the legacy Ollama cloud cache, and a cached Codex
row when Codex is enabled. It does not spawn Codex to refresh that row. Use `swarm usage` for live
readings from every enabled provider capability:

```
claude session: 42% — resets Sun 6 Sep, 19:00
claude weekly_all: 71% — resets Sat 12 Sep, 01:00
ollama session: 12% — resets Sun 6 Sep, 13:00
ollama weekly: 87% — resets Tue 8 Sep, 01:00
codex session: 24% — resets Sun 6 Sep, 19:00
codex weekly: 58% — resets Fri 11 Sep, 09:00
```

`quota` fetches Anthropic live and reads the legacy Ollama cloud cache (its cookie needs a
human, so it must not stall on one) and the cached Codex reading. `usage` asks enabled provider adapters for live
readings. Exit code 1 means **Anthropic** exhausted specifically, on a live or in-TTL reading;
a stale reading — the last good one, past its TTL (a failed refresh or a 429 hold) — marks itself `stale · read …`,
warns, and exits 0.

**`swarm ollama-usage`** owns the `:cloud` side's fetch and cookie — zero-dependency,
independent of your provider app's own tooling. First run: `swarm ollama-usage --cookie
'<value>'` saves it and fetches immediately; later calls reuse it. Exits 1 at 100% weekly,
falls back to cache when the cookie is expired or missing.

**`swarm cursor-usage`** saves a grok.com Cookie header with `--cookie '<value>'` and
reads the account-wide Cursor pool. Expired or unreadable cookies need re-saving; a failed
reading is unknown, not zero. Cursor's cost meter fits pool usage against per-model token
changes, so rows without enough measurements are unmeasured. The shared account pool also
includes editor use.

Both commands share `src/usage.mjs`, also consulted by the ultraswarm hook, so a reading
reads identically everywhere. Nothing arms itself — a provider is read only when
`providers.<name>.enabled` is `true`. A provider that can't take work now gets one
line beside the standing-mode block; a healthy provider says nothing.

## Model capability scores

Which model to use for what is otherwise decided by remembered incidents. `grade` records
what a run's `:cloud` leaves actually did; `perf` reads it back. Opt-in:
`"grading": { "enabled": true }` — off by default, `grade`/`perf` still answer by hand.

When enabled, the nudge appears on the engine's closing block, `digest.md`'s footer, and
the per-turn nudge hook (Claude: `UserPromptSubmit`; Codex: `Stop`) — once a turn, not
once a session. `swarm grade --waive <resultsDir>
--reason "<why>"` excuses a run without a store row. The manifest's author grades it — the
only party that knows what each leaf was *asked* for.

```bash
swarm grade --init <resultsDir>   # → <resultsDir>/grades.json, one row per model leaf, keyed by leaf id
# fill in session, and per row: domain, outcome, note, grades
swarm grade --file <resultsDir>/grades.json   # reads each leaf's model and provider from its result
swarm grade --waive <resultsDir> --reason "<why>"   # excuse a run instead — no store row
swarm perf --aspect search --domain godot
```

**Ten aspects, graded 1-10.** Four graded on every leaf; six only where the leaf stressed
them (`null` otherwise) — they co-occur freely.

| | aspect | the question |
|---|---|---|
| **universal** | `adherence` | did the asked job without wandering, inventing work, or ignoring a stated constraint |
| | `handoff` | could the next agent act on the output without coming back for more |
| | `truthfulness` | were its assertions actually so, or fabricated |
| | `depth` | did the real work, or produce a plausible-looking shell |
| **capability** | `discrimination` | right call at the right severity — real separated from noise |
| | `code` | understood the code it had to work in |
| | `search` | went after the right thing, and kept at it until it surfaced |
| | `web` | operated the web-search tools competently |
| | `vision` | interpreted an image correctly |
| | `geometry` | proportion, structure and layout came out right |

`domain` is one lowercase token naming the leaf's language/ecosystem (`godot`, `rust`,
`node`, `python`, `docs`) — never the repo or task. `outcome` (`completed | wrong | failed
| timeout | session-died | not-capable | quota | rate-limited | harness`) is separate from
the grades: the first two require grades, the rest forbid them — `not-capable` records the
model couldn't do the thing *on this harness*.

The last three are **infra outcomes**: the leaf never got to try. `quota` and
`rate-limited` are written onto the result by the scheduler when the provider ran dry or
throttled it (`grade --init` pre-fills them); `harness` is the grader's diagnosis after
reading the transcript — a lost path, a hook firing in the leaf, a timeout mid-write.
None of them is evidence about the model, so none lands on an aspect cell: they are
tallied per model, and `perf` prints that as a single `infra n` tail.

Each row also snapshots mechanical columns (`ok`, `durationMs`, `tokens`, `numTurns`,
citation counts) and the model's declared capabilities from the model roster — auditable
context, never a substitute for the grade.

**Store:** `~/.swarm/model-scores.jsonl`, append-only, line-atomic. Re-grading a run
replaces its rows rather than double-weighting the model.

**Reading `perf`.** Per aspect × model, each cell shows sample count `n`, raw `mean`, and a
`wtd` score weighted by evidence — `n < 5` is provisional; an aspect with no rows prints
`n=0` rather than being omitted.

**`swarm validate`** prints the record the seating is decided on when grading is on: a
`seats:` block per seated model (leaf ids, scores, cost band, seatable-frontier verdict) plus one
line for launchable models it didn't seat. `never graded` / `cost unmeasured` are written
in words, never a number — absence is not zero. Cost comes from the same per-provider rows `swarm cost` prints (rate cards, the Ollama meter, Cursor's pool), compared only inside one provider's unit; when no seated model has a cost at all, one `BLIND SEATING:` line says why. When the manifest seats no launchable model
below 20 graded rows, one `gap seat available:` line names the strongest candidate — seat it
on one bounded leaf; a grade at n<20 is not a verdict.

It also **refuses a dominated seat**: a model with an overall record of n ≥ 40 that a model
this machine can launch, over canon, beats on both quality and cost — unless the task carries
`"seatReason": "<why this seat>"` (`digest.seatReason` for the digest). `dominated by` therefore
only ever names a launchable model, and a per-column count never decides it: the verdict is the
overall record. Exit 1 writes no validated marker, so `run` refuses the same bytes.

**Validate and perf output is read whole.** It IS the seating record, so it **MUST NOT** be
piped through `grep`, `head`, `tail`, `Select-String` or any filter — to keep it, redirect to a
file with `> out.txt` and read that file whole. A PreToolUse hook denies the pipe; the prose says
it first.

**Context fit.** `swarm validate` refuses a seat whose `mustRead` reads (bytes/4, plus the prompt) exceed 50% of the seated model's declared `contextLength` — the other half is left for tool framing, output and a schema re-ask. It checks `fallbackModel` seats against their own windows, and counts only the ranges a `{path, lines}` entry names. A `:cloud` seat runs through the claude CLI, so its window is the CLI default (200k) unless the task sets `"contextWindow": "1m"`. A model whose roster row declares no `contextLength` is not checked; when its mustRead estimate is at least 100k tokens, `validate` warns with the seat and estimate, but never refuses it. When some reads cannot be sized — a `{{resultPath:…}}` entry, or a worktree leaf whose tree is cut at dispatch — the estimate prints as a `≥` floor; a task with nothing sizeable at all is not checked.

**`swarm perf --overall`** (grading on, a models cache present) opens with a `needs grades`
block: every launchable model below 20 graded rows, read from the whole store so `--model` /
`--domain` never add to it, and left out of the ranked table beneath. Newer generations of a
best-value, then frontier, elder come first, chipped `newer generation of <elder> (#rank, verdicts)`;
models with no predecessor follow. The elder's own row reads `[superseded by <successor>]`.

## Cost — the meter weight beside the score

`swarm cost` reads `~/.swarm/usage-history.jsonl` — one line per **live** usage fetch that
carried measurable weekly segments (cached readings bank nothing).

- **Weeks split on a falling count, never a falling percentage** — a model's cumulative
  `requests` only rises within a week, so a fall (or a model's absence) proves a reset.
- **One reading per model per week: that week's last snapshot** — averaging repeated views
  of one running total would weight by fetch frequency.
- **A rate is weighted by the requests that produced it** — a share below the page's 0.1%
  resolution contributes requests to the total but no rate: unknown, not zero.
- **The multiplier's floor is a measured model with ≥ 200 measured requests.** A model with
  no history is **unmeasured** — excluded from comparison entirely, neither free nor dear.

The dashboard Cost screen shows the newest model per family, whether or not it is denylisted; Performance keeps all generations. A newer model takes over its elder on the graded screens only once it has 5 graded rows: until then the elder stays, chipped `[superseded by …]`, and the successor's card reads `needs grades — newer generation of …`. The multiplier is
the per-request meter weight against that floor, printed beside the grades, never collapsed into one number. A
model is **dominated** when another is at least as good on both and better on one — the only comparison made,
since a ratio would let one cheap fluke leaf outrank a well-evidenced model.

**Best value is a threshold, never a ratio.** The card names the *cheapest* model still
worth seating: on the frontier, within `valueMargin` (default `0.5`) of the best such
candidate's quality, not thin, graded at least 5 times, and not a pending elder (unless it is the section's only candidate) — the margin used is printed, so the pick is judgeable. A model under 5 grades neither sets the bar, wins it, nor takes worst value. A rate card's base model keeps its row once a successor supersedes it (it is the multiplier unit), but it drops out of the best and worst verdicts. A row barred from the verdicts cannot knock another off the frontier either. Cost bands
(`providers.ollama.cloud.ollama.costBands`, default `[2, 5]`) render `$`/`$$`/`$$$` in the terminal. The
dashboard and model detail views draw one to five coins instead, tinted per provider and scaled
within that provider's own measured range (cheapest 1, dearest 5, log-spaced); unmeasured renders `—`, never a blank that would read as
dominated. Badges never appear on leaf/run rows (the terminal keeps its plain `$` bands).

### Rate cards — pulled, not typed

Ollama's list is *measured* from its weekly meter. Codex's, Claude's, and Antigravity's (Gemini API) are *published*, and
swarm reads them off the vendors' own pricing pages rather than anyone transcribing a
number: OpenAI and Anthropic serve markdown at `<page URL>.md` and Google serves Markdoc at `ai.google.dev/gemini-api/docs/pricing.md.txt`, so a refresh is a table parse.

```bash
swarm refresh-prices             # re-read the enabled providers' tables, bank them at ~/.swarm/rate-cards.json
swarm refresh-prices --dry-run   # parse and report what moved, write nothing
```

- **A disabled provider is never contacted or listed.** Its pricing page is not fetched (not even
  by `swarm refresh-prices --dry-run`), and it gets no section on `swarm cost` or the dashboard
  Cost screen. Only `providers.<name>.enabled` decides.
- **The shipped cards are seeds, not the source of truth** — the last hand-read of each
  table, so a fresh or offline install still ranks honestly. The first refresh supersedes
  them, and a fixture test pins each seed against the page it was read off, so a seed
  cannot drift from the table unnoticed.
- **A stale card refreshes itself every 12 hours.** The roster also triggers a refresh
  when it gains a model the card has not seen; models leaving the roster do not. After a
  failed refresh, retries for that provider back off for one hour — a vendor whose page
  moved never holds a reachable vendor's prices stale. Both `swarm cost` and the dashboard
  Cost screen use these rules. Offline, the cached card stands and its banner says so.
- **A parse that comes back empty or implausible is refused, never banked** — that failure
  has no symptom except every model silently reading `unpriced`.
- **A family does not share one price.** Every row is its own published line: `sonnet-4-6`
  bills $3/$15 against `sonnet-5`'s $2/$10, and `opus-5-5` undercuts `opus-5`. A dated id
  (`claude-haiku-4-5-20251001`) prices as the undated row the table publishes.

## Dashboard

A read-only web dashboard over `~/.swarm/runs`, built for a phone on your LAN: every
project's runs, a run's live graph and roster, a leaf's tokens/activity/output, a finished
run's digest, and a Performance page ranking the model score store. Refreshes itself while
a run is live.

```bash
swarm serve --daemon            # start in the background; prints the URL to open
swarm serve status | stop | restart | enable | disable
swarm serve doctor              # checks port, pid, autostart, version, firewall, tls
swarm serve install-autostart   # start it with Windows
swarm serve uninstall-autostart # remove the Windows startup task
```

Settings live under `dashboard` in `~/.swarm/config.json` (port, bind address, access
token, refresh timings) — `/swarm:swarm setup` walks them; `dashboard.enabled: false`
turns it off.

### https — for the phone app

`dashboard.https: true` serves the dashboard over TLS on the same port, from a CA swarm
generates itself under `~/.swarm/tls/`. It is off by default: turning it on changes the
scheme, so the old `http://` bookmarks and home-screen icons stop working.

What it buys is the reason to want it. Chrome only mints a standalone dashboard app (a
WebAPK) for a secure origin, and Google's minting server rewrites that app's scope to
`https://<host>:<port>/` — a plain-`http` start URL falls outside the scope, so every
launch opens in a browser tab instead of the app. Brave and other Chromium builds cannot
mint one at all. Over https, Chrome installs the dashboard as an app.

**The CA has to be installed once per phone, and once on this PC.** Swarm prints both
steps when it starts the daemon; neither is ever done for you.

- **On the phone** — open `https://<host>.local:<port>/swarm-ca.crt` on the phone and
  install the downloaded certificate as a CA credential. Until it is installed the
  browser shows a certificate warning and Chrome will not mint the app.
- **On this PC** — the daemon prints the host-trust command for the platform it is on
  (Windows: `certutil -addstore -user Root <ca.crt>`, no elevation needed; macOS:
  `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db
  <ca.crt>`). It adds swarm's root to the machine's own trust store, so the browser
  here stops warning too. On iOS the installed profile is not enough on its own — the
  certificate also has to be given full trust under **Settings → General → About →
  Certificate Trust Settings**, or the browser warns regardless.

The root is valid for ten years and is **never rotated automatically**: rotating it
would silently untrust every phone. To rotate it, delete `~/.swarm/tls/`, restart the
daemon, and install the new root on each phone again.

The root is **name-constrained**: it can only vouch for `.local` names, `localhost` and
private or CGNAT IPv4 addresses (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `127/8`),
and it cannot sign intermediate CAs (`pathlen:0`). A leaked `ca.key` therefore cannot
impersonate a public site on any device that trusts it. The flip side: the dashboard
validates only at those names, so a public IP or DNS name is left out of the certificate.

`swarm serve doctor` reports `tls` (the leaf certificate is valid and covers the
names the launcher prints) and `tls-host-trust` (this machine trusts the root) when
https is on. `tls-host-trust` is `unknown` off Windows, and an `unknown` never fails the
run.

## Status bar — the fleet bar

```bash
swarm statusline install   # writes ~/.swarm/statusline.mjs, prints the settings.json block
```

Shows every live run this session launched: `swarm ▮1 · sweep 3/8 ◐ minimax-m3 (+2 more)
1.2M · ⚠ sweep verify-b quiet 6m` — ok/failed/quiet counts, the deepest running leaf's model
with `(+n more)` counting the *other running leaves* (not distinct models), and the run's
work tokens, read from `run.log` the same way the dashboard and `swarm status` do (never from scanning
`results/` for file presence). Only runs launched by *this* session show (the engine
stamps the launching session id); a manual run with no stdin shows every live run.
`/swarm:swarm setup` offers this install as one of its stages.

`settings.json` points at a self-resolving shim (`~/.swarm/statusline.mjs`), never at the
plugin's cache path — the shim looks up the installed plugin on every paint, so plugin
updates never break the bar. The printed block carries `"refreshInterval": 5`, since Claude
Code otherwise repaints a status command only on conversation updates and an idle bar would
freeze on its dispatch-time counts.

## Completion notification

Set `notifyCmd` in `~/.swarm/config.json` to fire a command when a run finishes (tokens:
`{status}`, `{digest}`, `{summary}`) — e.g. ping yourself via the slack-bridge plugin:

```json
{ "notifyCmd": "claude-slack notify --message \"{status} — digest: {digest}\"" }
```

Fire-and-forget: spawned detached, errors swallowed, never affects the run's exit code.

## The CLAUDE.md nudge

Make offering swarm a standing habit by adding one line to your CLAUDE.md:

```markdown
**When a request decomposes into ≥3 independent bounded leaves**: offer to fan it out via the swarm skill — AskUserQuestion with the draft manifest as the preview — before working inline.
```

## Ultraswarm standing mode

`"swarm": { "always": true }` in `~/.swarm/config.json` is standing consent: the swarm
skill runs its full ceremony (orchestrating-agents, executing-swarms, `models`, `validate`)
then prints its derivation (partition, block, graph) and dispatches without an
`AskUserQuestion`. A `SessionStart` hook announces it each session, mode-bracketed
(`[swarm leaves launchable here]` when any enabled provider's `allowedRoots` covers the cwd,
`[cwd outside every allowedRoots — no swarm leaves]` otherwise). The keyword
**`ultraswarm`** in a prompt injects the same block for that session without the config flag.

## Dispatch nudges

Two `PreToolUse` hooks intercept the tools that fan work out without going through swarm.
Both are speed bumps by default — they fire at most **twice per session** and a retry passes
straight through. Under standing mode (`swarm.always`), the Agent nudge becomes a **hard block
with no budget**; the Workflow nudge does so only when an alternative provider is armed, because
without one swarm has nowhere to send the work. Both stay silent in pipeline child sessions
(`CORRELATION_ID`).

| Hook | Tool | Fires when | Disable |
|---|---|---|---|
| `workflow-nudge.mjs` | `Workflow` | alternative models are armed (an enabled provider resolves to `allowedRoots`) | `"swarm": { "workflowNudge": false }` |
| `agent-nudge.mjs` | `Agent` | the call leaves **`model`** unpinned | `"swarm": { "agentNudge": false }` |

The agent nudge deliberately does *not* check arming. An `Agent` call with no `model` inherits
the session model, so an Explore sweeping filenames runs at opus rate for work fable or haiku
does identically — a live burn on a machine with no alternative provider configured at all.
Pinning `model` always passes, standing mode included: a deliberate single leaf on Anthropic is
a legitimate shape, and the budget is spent only on genuinely unpinned calls.
