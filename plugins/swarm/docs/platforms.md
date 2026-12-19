# Platforms and providers

For anyone setting up swarm on a particular OS or wiring up a provider: what each one needs,
how to switch it on, and how to check it works.

## Requirements at a glance

- **Claude leaves:** `claude` on PATH. All registered hooks run natively in the Rust launcher
  with no Node required (hook command strings are unchanged, so Codex does not re-trust).
  Node 22 or later is still required on PATH for the `swarm` CLI and engine until Stages 2–4.
  With no native binary installed, the wrapper never falls back to Node: it reports the
  missing binary path and the fix (reinstall the plugin, or rerun its fetch) — a
  `SessionStart` hook emits that line as a `systemMessage`, a `deny`-posture entry denies
  with it as the reason, and an `allow`-posture entry lets the call continue and writes the
  line to stderr.
- **Ollama `:cloud` rows:** a recent Ollama with `/api/experimental/model-recommendations`
  (~v0.23+).
- **Codex rows:** opt-in. They need the configured `codex` app-server command.
- **Cursor:** opt-in under `providers.cursor.enabled`. See [Cursor](#cursor).
- **Antigravity:** opt-in under `providers.antigravity.enabled`. See
  [Antigravity](#antigravity).

A provider is used only when `providers.<name>.enabled` is `true`. `/swarm:swarm setup`
(Stage 1 and Stage 1b) walks each one.

An existing install keeps working after a plugin update without re-running `swarm install`:
the resolver copy already on disk forwards to the launcher by its existing route. Re-running
`swarm install` refreshes that copy and drops one Node start from each command. Re-running
`swarm statusline install` once swaps the Node status-bar shim for a native binary copy pinned
to the current state root (re-run after a plugin update to refresh the bar logic).

### The native binary

The launcher is downloaded, not committed. The first session start or hook call after an
install or upgrade fetches the platform asset named by the installed `bin/release.json` tag
from GitHub Releases, checks its SHA-256 against that release's `SHA256SUMS`, and publishes it
to `bin/`. It never uses `latest` and never takes the tag from the host's cached version
folder. A platform the release does not build for is recorded once and not retried. When the
plugin folder is read-only the binary is published under `$SWARM_HOME/bin/<key>/` instead, and
every attempt appends a line to `$SWARM_HOME/fetch/<key>/fetch.log`, which `swarm doctor`
reports.

In WSL service mode the distro fetches its own Linux artifact into the service copy; the
Windows `.exe` is never copied into that tree. A forwarded request carries the plugin identity
and re-syncs a changed copy before dispatch, so a plugin update applies on the next request,
while `swarm service install` is still what restarts the service and rewrites its unit.

## Windows

Swarm runs natively on Windows, and every feature is available there: the dashboard and its
autostart task, the status bar, and the CA host-trust command (see
[dashboard](dashboard-and-notifications.md)). Leaves run on the Windows file system unless
you turn on WSL service mode.

## WSL service mode

This is for Claude Code running on Windows. With a `wsl` block in `~/.swarm/config.json`,
Windows callers send the run-side commands to a service inside a WSL distro. Leaves run in
the distro, and their clones, trees and run dirs go on its ext4 file system. Code and results
move over git through the service, and Windows reads run dirs through the service. Every provider a manifest
uses must be installed and signed in inside the distro, Cursor's Agent CLI included. With no
`wsl` block, swarm behaves exactly as it does without WSL mode.

```json
"wsl": { "distro": "my-distro" }
```

Every key other than `distro` is optional, and all paths are Linux paths inside the distro:

- `port` defaults to 7332.
- `cloneRoot` defaults to `~/code`.
- `treeRoot` defaults to `~/.swarm/.worktrees`.

`overrides` may set only `projects`, `notifyCmd`, `claudePath` and `mcp`, for the distro's
own commands and paths:

```json
"wsl": { "distro": "my-distro", "overrides": { "notifyCmd": null } }
```

`allowedRoots` can never be overridden, so governance stays one list.

**Prerequisites in the distro:**

- systemd
- git
- Claude Code, signed in
- Node 22 or later (only if using Node-based providers such as `codex`, or remaining Node-forwarded commands like `usage`/`refresh-prices`; `swarm service` itself runs natively via the Rust binary)

A swarm plugin installed in the distro's own Claude is fine. Service leaves load the
service's copy, which has the same name and takes precedence. Ollama and Codex leaves need
their own install there. `validate` refuses a manifest that uses a provider the distro
cannot run.

### Installing the tooling in the distro

`/swarm:swarm setup` Stage 7g does this for you. By hand, for every provider you have
enabled (a Windows install does not count, because the leaves run in the distro):

- **Claude Code**: `claude`, then `/login`. This is always required, because leaves and the
  digest need it.
- **Ollama**: install it into `~/.local` (no sudo needed). Run `ollama serve` as a systemd
  *user* unit: create `~/.config/systemd/user/ollama.service` with `Restart=always`, then run
  `systemctl --user enable --now ollama`. Sign in with `ollama signin` for `:cloud` models.
- **Codex**: `npm i -g @openai/codex` under a user npm prefix. Sign in with `codex login`.
- **Cursor**: its install script puts the CLI under `~/.local/share/cursor-agent`. Sign
  in with `cursor-agent login`.
- **gh**: only needed when leaves open PRs. Sign in with `gh auth login`.

To check whether a tool is already there:
`wsl.exe -d <distro> -- bash -lc '<tool> --version'`.

### The service

```bash
swarm service install    # token, systemd user unit, linger, plugin copy, distro shim
swarm service start | stop | restart | status
swarm service doctor     # exits 1 when any check fails
```

`install` does the following:

1. Writes the token to `~/.swarm/wsl-token` in your Windows home. Only you can read it, and
   it is never printed.
2. Copies the plugin into the distro. Later forwards keep that copy current on their own: each
   forward carries the plugin's identity hash, and a changed hash re-syncs the copy before the
   engine spawns, so a plugin edit needs no new `install`.
3. Writes the systemd user unit `swarm-service`.
4. Writes the distro shim `~/.local/bin/swarm-service`. It is not named `swarm`, so a swarm
   installed natively in the distro keeps that name.
5. Enables linger. If that needs a password, it prints the
   `sudo loginctl enable-linger <user>` command to run in the distro and copies it to the
   clipboard.

Each request is served by the requester's own plugin version. The service syncs the
requester's copy of the plugin, then hands the request to that copy's handler, so a plugin
update takes effect on the next request without a restart. `status` still reports the version
the service process itself was installed from; that is the listener, not the code serving
requests.

The unit stops only the service process (`KillMode=process`), so `swarm service stop` and
`restart` leave live runs and their leaves running to completion. `wsl --shutdown` still ends
them. A unit written before this setting lacks it: run `swarm service install` once, when
`swarm service status` shows `"live":0`, to rewrite it.

With Antigravity enabled, install also registers the plugin with the distro's `agy`. If
`agy` isn't on the distro's login PATH, it says so: install `agy` there, then re-run
`swarm service install`.

### How code and results move

Git carries the code in both directions, and the service is the only remote. Before a forward,
the client starts the snapshot from HEAD and carries your tracked edits and deletions — changes
to files Git already tracks ride along. New untracked files do not, and neither does a new file
you have only `git add`ed — it is not in HEAD. Commit a new file before dispatch if a leaf needs
it. The snapshot is recorded under `refs/swarm/snapshot/<run>` in your repo, and that
ref is pushed to the service. A tree with no tracked edits or deletions makes the ref point at
HEAD itself; one with changes adds a snapshot commit on top of HEAD. The
service cuts the leaves' detached worktree from it. Swarm's own branches come back the same way:
the client fetches `swarm/<run>/…` from the service. Both directions use the service's git
endpoint, which needs the bearer token in `~/.swarm/wsl-token`; an unauthenticated request is
refused. The repo itself never crosses `/mnt`, so there is no `/mnt` copy of it. The service
still reads `~/.swarm/config.json` through `/mnt/c` on each forward (small and bounded), and
re-copies the plugin source from there only when the client's plugin hash changes.

Run dirs stay on the distro's ext4, under `~/.swarm-service/runs`. `status`, `wait`, `report`,
stop and the dashboard read a WSL run through the service's `/runs` endpoints. The requester
mirrors it at its own spelling of the results dir, so the run reads as a local one.

### Automount stays on

Do not turn automount off in the distro's `/etc/wsl.conf`. The service reads its config, token
and plugin source through `/mnt/c`, so with automount off it cannot start or re-sync.
`swarm service doctor` reports the setting as `automount-off`. That report is informational:
neither state is refused.

### What is forwarded to the distro

These commands go to the service:

- `validate`, `run`, `ask`, `prune`
- `wait`, when the run it names was made through the service
- `models`, `quota`, `usage`
- `mcp` and `plugins`, except `mcp set` and `plugins set`, which edit the Windows config

`wait` on any other run, `status`, `stop`, the dashboard and everything else stay on
Windows. If the service can't be reached, you get an error that names the fix. Swarm never
quietly falls back to running on Windows.

### Where a run lives

A run resumes where it started: a run started on Windows stays on Windows, and a run started
in WSL stays in WSL. A `host` that contradicts the run is refused; to get past that, use a
new `resultsDir`. `wsl --shutdown` stops the service and every live engine, so re-run the
same manifest once the service is back.

On either host, a run started from a git worktree is filed under the repo's main checkout,
`~/.swarm/output/<main checkout>/`, not under the worktree's own path.

### Choosing the host per run

`host` is a top-level manifest key: `"host": "windows"` or `"wsl"`. Without it, the config
decides.

- `"windows"` runs the engine on Windows even with WSL mode on. Use it for a run whose
  leaves need tools that only exist on Windows: MSBuild, PowerShell 5.1, or an MCP server
  that only runs on Windows. A session inside the distro refuses it with
  `dispatch this manifest from a Windows session`.
- `"wsl"` on a machine with no `wsl.distro` is refused, with the fix named.

Child manifests may not set `host`. `validate` prints `host: <value> (manifest)` when it is
set.

### Reading `swarm service doctor`

Each line is `ok` or `FAIL`, then the check name and a detail. Every check must be `ok`.
For each `FAIL`, read the detail line, which names the fix when there is one. The checks:

| Check | What it checks |
|---|---|
| `unit-active` | the `swarm-service` systemd user unit is running |
| `linger` | linger is enabled, so the unit outlives your login |
| `port-from-windows` | Windows can reach the service port |
| `token` | the shared token is in place |
| `node-22` | the distro has Node 22 or later |
| `git` | git is installed in the distro |
| `claude-signed-in` | Claude Code is signed in in the distro |
| `provider-<id>` | each enabled provider other than Claude can run in the distro |
| `plugin-copy-version` | the distro's plugin copy matches the Windows version |
| `agy-plugin-in-distro` | (only with Antigravity enabled) the plugin is registered with the distro's `agy` |
| `clone-root-ext4` | `cloneRoot` is on ext4 |
| `tree-root-ext4` | `treeRoot` is on ext4 |
| `mount-root` | Windows drives are mounted in the distro (`/mnt/c` exists) |
| `automount-off` | (informational, never a `FAIL`) whether `/etc/wsl.conf` turns automount off, which the service cannot run under (see above) |
| `overrides-resolve` | the `claudePath` and `notifyCmd` commands in `wsl.overrides` exist in the distro |

## Linux

Swarm runs natively on Linux, with the same setup and no WSL step: Stage 7g is skipped on
any host that isn't Windows. Provider CLIs install the usual way. For example, the Cursor
Agent CLI resolves from `~/.local/share/cursor-agent/versions`.

## Codex as a host

Codex can host swarm as well as being a provider. Swarm installs into Codex from the same
plugin tree.

```bash
codex plugin marketplace add andrewmaston1988/claude-plugin-marketplace
codex plugin add swarm@andrewmaston1988-claude-plugins
```

The marketplace name is the same as the Claude install's on purpose, so
`swarm@<marketplace>` is one identity on both hosts, and `swarm install` works from either.
Codex has no plugin registry file, so swarm reads `~/.codex/config.toml` for the entry that
enables it and uses the newest enabled install. `SWARM_PLUGIN_REGISTRY` still names a
Claude-style registry, and setting it turns off the Codex lookup.

**Codex runs swarm's hooks only after you trust them.** Codex asks you to trust a plugin's
hooks once, in an interactive session. Headless `codex exec` (which every Codex leaf is)
silently skips untrusted hooks. So trust them before you dispatch Codex leaves, and the
leaves inherit that trust. After upgrading to a release that changes the hook command, trust
swarm's hooks again in one interactive session; until you do, headless `codex exec` leaves
skip the changed hooks. These hooks then run on both hosts:

- the session-start notice
- `dispatch-gate`
- `foreground-guard`
- `leaf-guard`
- `grade-nudge`
- `prune-nudge`
- `port-nudge`

Differences on a Codex host:

- **Failed shell calls.** Codex has no `PostToolUseFailure` event, so a failed shell call is
  only seen through `PostToolUse`.
- **Task `settings`.** Codex tasks accept `settings` with only an `env` key. Per-leaf
  environment variables reach the Codex process, and any other settings key is refused by
  name.
- **Write confinement.** Codex writer leaves can only write inside their own worktree plus
  `outputDir`, the same write guard Claude writers get. On Codex it applies to
  `apply_patch`, and only once you have trusted swarm's hooks in an interactive Codex
  session. Shell writes are not guarded on either host.
- **The dispatch gate.** Codex has no `Skill` tool, so reading a swarm `SKILL.md` through
  the shell is what the dispatch gate counts as invoking it.
- **Foreground dispatch.** Codex has no `run_in_background`, so the gate lets a Codex host
  dispatch in the foreground.

## Codex as a provider

Codex is opt-in. Discovery lists the models your account can see through the app-server's
`model/list`. `swarm quota` shows a cached Codex row when Codex is enabled, and
`swarm usage` reads it live. Two optional keys exist: `providers.codex.additionalDirs` and
`providers.codex.appServerArgs`.

## Cursor

Cursor is a provider only: there is no Cursor plugin manifest, so swarm cannot be installed
into Cursor.

1. Enable `providers.cursor.enabled` (shipped off).
2. Install the Cursor Agent CLI and run `agent login`, or set `CURSOR_API_KEY`. Swarm uses
   the newest version under `LOCALAPPDATA/cursor-agent/versions` on Windows, or
   `~/.local/share/cursor-agent/versions` on Linux, and passes `--trust`.
3. No allow entries are needed up front: while a leaf runs, swarm grants `Shell(*)` in
   its tree's own `.cursor/cli.json`, so it can run any program the global config does
   not deny. The `~/.cursor/cli-config.json` deny list still applies, and standing
   `permissions.allow` entries there are what the `run` preview prints before you
   confirm. A program Cursor refuses that never runs in an accepted call fails the
   leaf with `shell-refused`, naming the refused programs and pointing at the
   effective deny rules; a refused call the leaf retries successfully does not
   fail it. Swarm never passes `--force`.
4. For the account-wide usage pool, copy the grok.com Cookie header that contains
   `cursor-csrf-token` and run `swarm cursor-usage --cookie '<value>'`. It is saved to
   `~/.swarm/cursor-cookie.txt`. Never paste credentials into chat.

Discovery lists `composer-2.5`, `cursor-grok-4.5-{low,medium,high}`,
`cursor-grok-4.6-{low,medium,high,xhigh}` and `grok-4.7-{low,medium,high,xhigh}`. Cursor
leaves always need a worktree. They reject settings, effort, context windows and narrower
write roots that Cursor doesn't support; see
[manifest fields](../skills/swarm/manifest-fields.md). In WSL mode, install the CLI and
sign in inside the distro — the leaves run there, and the `Shell(*)` grant rides each
leaf's tree.

Usage: an expired or unreadable cookie needs saving again, and a failed reading counts as
unknown, not zero. Cursor's cost meter estimates each model's cost by fitting pool usage
against its token use, so models without enough measurements show as unmeasured. The
account pool is shared with your editor use.

A usage-limit error (`PRO_USER_USAGE_LIMIT`, `FREE_USER_USAGE_LIMIT`, "usage limit") ends
a Cursor leaf as `quota`, and `resource_exhausted` ends it as `rate-limited`, so
`fallbackModel` applies as it does for other providers. Reasoning keeps a leaf live on the
dashboard; the reasoning text is never shown.

Cursor leaves don't load the plugin's hooks, so while a leaf runs, swarm writes
`<tree>/.cursor/hooks.json`. Its `beforeShellExecution` entry runs the leaf guard. Any
entries the repo already had come first. The file is removed before collect, or a tracked
one is restored byte for byte, so it never shows in the diff. That Cursor actually runs
this hook has not yet been checked against a live Cursor leaf. Until it has, the leaf's
cleared `GIT_*` variables are the only leak protection known to work on Cursor.

## Antigravity

Antigravity is a provider. The repo documents no way to drive swarm from an Antigravity
session.

1. Enable `providers.antigravity.enabled` (shipped off).
2. Install the Antigravity CLI (`agy`) and run `agy` once to sign in. On Windows, swarm
   looks on `PATH`, then falls back to `%LOCALAPPDATA%\agy\bin\agy.exe`.

What to expect:

- **Models.** Discovery lists the 11 first-party Gemini 4 ids:
  `gemini-4-{neon,carbon,hydrogen}-{low,medium,high,xhigh}`. Orchestrators and third-party
  Claude rows are left out.
- **Sandboxing.** Every leaf runs under `--sandbox --disable-slash-commands`, in a worktree
  the scheduler creates, never in your live checkout.
- **Usage.** Usage is read directly with `agy usage --json`: the 5-hour and weekly Gemini
  pool, with no cookie needed. Pricing refreshes from
  `ai.google.dev/gemini-api/docs/pricing.md.txt`.
- **Hooks.** Antigravity loads swarm's guard hooks only from a swarm plugin installed into
  `agy`. In WSL mode, `swarm service install` does this for you, and `swarm service doctor`
  checks it as `agy-plugin-in-distro`.
- **What still loads.** Antigravity's own MCP servers and workspace rules still load in
  leaves. `mcp.off` entries that overlap them are refused.

## Ollama

Ollama `:cloud` models need a recent Ollama (~v0.23+), signed in for cloud models. Discovery
and its quirks are covered in [manifests → model discovery](manifests.md#model-discovery).
`swarm ollama-usage` reads the weekly meter; see
[results and recovery](results-and-recovery.md#usage-and-quota-readings).
