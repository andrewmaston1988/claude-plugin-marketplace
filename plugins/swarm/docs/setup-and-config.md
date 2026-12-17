# Setup and config

For anyone who already runs swarm and needs to know what each config key does, how to fence
leaves per repo, and what a leaf starts with.

## Setup

```bash
/swarm:swarm setup   # writes ~/.swarm/config.json, explains every key, edits what you name
```

The shipped `config.default.json` is overwritten on every plugin update. Your own config is
the only copy that survives, so re-run `swarm config init` after an update to pick up new
keys. It writes the shipped keys and keeps the values you already have.

### `allowedRoots`: the key that arms dispatch

```json
{ "allowedRoots": ["C:/personal-projects"] }
```

There is one list, and it covers every provider, Claude included.
`providers.<name>.allowedRoots` still exists, but it only NARROWS the top-level list: the
two are intersected. A provider entry can never add a root or widen one.

Provider identity lives under `providers`. Older provider-shaped config is still read for
compatibility, and it does not change the provider names a manifest uses.

**Why (data governance):** your organisation may have a data agreement with Anthropic but
not with other model providers. Dispatch to anything other than Claude is therefore
**deny-by-default**: a task whose effective `cwd` isn't under a listed root fails
validation. With no list configured, nothing dispatches until `swarm setup` writes one. List
only the roots that are cleared to leave for your provider.

Swarm's own leaf worktrees live under `treeRoot` (`~/.swarm/.worktrees` by default), outside
every root. A task there is judged by the repo its tree was cut from, so each provider's
roots still apply. In WSL mode, a cwd inside a service clone or snapshot named by the run's
path map is judged the same way: by its repo's Windows (logical) root.

### The config keys

These keys are documented in `config.default.json`, with their defaults:

- `providers.<name>.*`
- `concurrency`, `timeoutMs`, `minFreeMemMb`, `valveFreeMemMb`
- `disable1mContext`, `mcp`, `projects`
- `heartbeatSecs`, `quietWarnSecs`, `retry.*`
- `quotaPreflight`, `quotaWarnPct`, `quotaCacheSecs`, `quotaPatterns`
- `modelDenylist`, `resultInlineCap`
- `treeRoot`, `reclaimDirs`, `wsl.*`, `worktreeBranchPrefix`, `notifyCmd`
- `grading.enabled`, `dashboard.*`, `swarm.*`

`setup` walks the ones worth changing.

`reclaimDirs` names the git-ignored build dirs removed from trees a run keeps, at run end
and in `prune` (default `["target", "node_modules"]`); `[]` turns reclaim off. See
[results and recovery → reclaiming build dirs](results-and-recovery.md#reclaiming-build-dirs).

These optional keys have no shipped default:

- `allowedRoots`, `providers.<name>.allowedRoots`
- `display.money`, `claudePath`, `models`/`modelCache`, `quotaUsageUrl`
- `costWarn`/`costWarnUsd`/`costWarnTokens`
- `providers.codex.additionalDirs`, `providers.codex.appServerArgs`

Without roots configured, dispatch is denied. Money figures stay off unless you turn them on.

### Credentials

Each provider CLI uses its own app's sign-in. Usage cookies are stored separately.

Swarm's own secret is the WSL service token. `swarm service install` writes it to
`~/.swarm/wsl-token` in your Windows home, readable only by you, and the client and service
authenticate with it. Install keeps an existing token. To rotate it, delete the file and
re-run `swarm service install`. The service re-reads the file on every request, so rotation
takes effect on the next request with no restart.

### Provenance of fetched figures

Every fetched figure (`validate`, `run`, `models`, `ollama-usage`) says where it came from.
When a live fetch fails (an expired cookie, a network error, a timeout), you still see the
last cached reading, but never on its own. Every render starts with a `/!\ Cookie Expired` /
`Network Error` / `Fetch Timed Out` / `No Cookie` banner and an absolute UTC `last seen`
timestamp.

`validate` fails only on a *live* exhausted reading. A cached 100% reading gives a warning
instead, since the window may have reset since. `validate` and `run` refuse a live exhausted
`:cloud` seat only when it has no `fallbackModel` outside Ollama. A seat with one gives a
warning and runs on its fallback.

## Per-repo leaf guard (`projects`)

**Default tools:**

- A Claude or Ollama task with no `allowedTools` gets `Read,Grep,Glob,Skill`, plus the
  machine's MCP servers minus `mcp.off`. The repo's `projects[].mcp.on` or the task's own
  `allowedTools` can turn a server back on.
- A Codex task gets `Read,Grep,Glob`.
- An explicit `allowedTools` replaces that default completely. Name MCP servers literally,
  such as `mcp__scout`.
- Every task with `returns` also gets `StructuredOutput`.

`allowedTools` scopes tool *names*, not what a tool is asked to do. `projects` wires a
**repo-owned PreToolUse hook** into every leaf that runs under that repo:

```json
{ "projects": [{ "name": "myrepo", "hooks": { "preToolUse": "python scripts/leaf_guard.py" } }] }
```

Before every tool call, swarm runs that command from the leaf's cwd, with the usual
PreToolUse payload on stdin.

- **Exit 0 allows** the call.
- **Exit 2 denies** it. stderr is the reason the leaf is shown.
- **Anything else also denies**, and says why: another exit code, a timeout, or a failure
  to start. The guard fails closed.

Use it to:

- keep build and test commands to a serial tail
- block network access or `git push`
- require an edit marker
- keep a leaf off a secrets path

Anything you can express from the payload is one `if` away.

Swarm matches a task to a repo by the repo's basename. It uses the repo's MAIN worktree,
falls back to the cwd, and matches case-insensitively on Windows. A repo with no entry runs
unguarded, and interactive sessions never see the guard. `validate` probes each guard once
with a harmless payload, so a broken script fails the manifest before any leaf spends
anything. A task opts out only with `"leafGuard": false`. Nothing in `env`/`settings.env`
can fake or clear the guard.

## Leaf MCP servers (`mcp`)

A leaf starts every MCP server the machine knows unless the config turns one off. A server
that is turned off is never started; it is not merely hidden. Swarm passes it as
`deniedMcpServers` in the leaf's own `--settings`, so
`permissions.defaultMode: "bypassPermissions"` cannot bring it back. One block has the same
shape machine-wide and per repo:

```json
{
  "mcp": { "off": ["blender", "plugin:slack-bridge:slack-bridge-remote"] },
  "projects": [
    { "name": "rts-mobile", "mcp": { "on": ["blender"] } }
  ]
}
```

A leaf's off set is `mcp.off`, minus its repo's `projects[].mcp.on`, minus every server its
own `allowedTools` names. `mcp__blender`, or any `mcp__blender__*` tool, turns `blender` on
for that one leaf with no config edit. With no `mcp` block, or an empty `off`, every server
starts; that is the shipped default. Servers are named the way the CLI names them: `blender`,
and plugin servers as `plugin:<plugin>:<server>`.

```bash
swarm mcp list [--json]                              # the roster, today's on/off state, and the repos that turn one back on
swarm mcp set --off <a,b> [--repo <repo>=<servers>]… # write the answers and print what each repo's leaves start
```

`/swarm:swarm setup` (Stage 7e) walks both for you. `set` replaces the whole setting: the
flags you pass ARE the new state, so a repo you leave out loses its `on`.

**Codex leaves are unaffected.** They load their servers from `~/.codex/config.toml`.

## What a Claude leaf loads

Every Claude and Ollama leaf runs with:

- `outputStyle: "default"`. Its voice comes from its prompt and its `returns` schema.
- `--exclude-dynamic-system-prompt-sections`. This keeps the cwd and environment out of the
  cached prefix.

A task's own `settings` cannot switch either back.

### Leaf plugins (`plugins`)

Plugins are turned on and off the same way as MCP servers:

- `plugins.off` in `~/.swarm/config.json` lists the plugin ids (`name@marketplace`) that
  leaves do not load.
- `projects[].plugins.on` gives one back to a repo's leaves.

Swarm passes them as `enabledPlugins: { "<id>": false }` in the leaf's `--settings`.
`validate` prints `leaf plugins: off <ids>` beside `leaf mcp:`.

```bash
swarm plugins list [--json]
swarm plugins set --off <a@m,b@m> [--repo <repo>=<plugins>]…
```

`/swarm:swarm setup` (Stage 7f) walks both. `swarm@<marketplace>` is never offered, and
`set` refuses it, because the leaf guards are its hooks. A plugin cannot be off while its
`plugin:<plugin>:*` MCP server is on for some repo. `swarm plugins set`, `swarm mcp set` and
`validate` all refuse that combination and name both fixes.

### Verifier leaves

A `role: "verifier"` leaf also loads only the built-in tools it names. Its `--tools` is:

- its `allowedTools`, reduced to bare tool names
- `ToolSearch`
- `StructuredOutput`, when it has `returns`

It also gets `--disable-slash-commands` unless it lists `Skill`. Writer leaves keep the full
built-in set.
