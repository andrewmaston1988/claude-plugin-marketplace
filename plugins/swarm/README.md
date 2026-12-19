<p><img src="docs/assets/swarm.svg" alt="swarm" width="96"></p>

# swarm

**Run work on other AI models without leaving Claude Code.**

Swarm hands bounded jobs to models your Claude session isn't using: Codex, Cursor, Gemini
through Antigravity, Ollama's cloud models, or another Claude tier. A job can be a code
review, a sweep of a codebase, a batch of mechanical edits or a second opinion. The jobs run
in parallel in the background. Your session gets back one short digest, not their raw output.

<p>
  <img src="docs/assets/claude.svg" alt="Claude" height="36">&nbsp;
  <img src="docs/assets/ollama.svg" alt="Ollama" height="36">&nbsp;
  <img src="docs/assets/codex.svg" alt="Codex" height="36">&nbsp;
  <img src="docs/assets/cursor.svg" alt="Cursor" height="36">&nbsp;
  <img src="docs/assets/antigravity.svg" alt="Antigravity" height="36">
</p>

```mermaid
flowchart LR
  you["Your Claude Code session"] -->|approve a plan| swarm(("swarm"))
  swarm --> a["review on Codex"]
  swarm --> b["sweep on Ollama"]
  swarm --> c["edits on Cursor"]
  a & b & c --> digest["one digest"]
  digest --> you
```

## What it looks like

In an ordinary Claude Code session, you say:

> swarm a review of this branch: security, performance and API design, each on a different model

Swarm writes a plan that names every job and the model each one runs on, and shows it to you.
Nothing runs until you approve it. The reviewers then work side by side, each on its own
provider's subscription. Your session reads one digest: the findings with file and line, and
where the reviewers disagreed.

## Why teams use it

- **It spends other budgets, not this one.** Each job draws on its own provider's
  subscription and has its own context window. Claude spends only the tokens it takes to read
  the digest. Swarm reads each provider's usage meter before it dispatches, and it works
  around quota walls and rate limits during the run.
- **Different models catch different things.** Put one question to five models, judge a
  change with a panel drawn from different model families, or run the same job twice and
  compare.
- **Code goes only where you've cleared it.** Nothing dispatches until you list the folders
  that are allowed to leave the machine. A job outside that list is refused before it starts,
  which matters when your data agreement covers Anthropic and no one else.
- **You can watch it.** `swarm serve` puts every run on a dashboard you can open on your
  phone. It shows the job graph, each model's progress and token spend, the digests, and how
  well each model has scored on your work so far.
- **Runs survive.** Results are written to disk. You can resume a run from any session, ask a
  finished job a follow-up question with its context still loaded, and give every job that
  writes code its own git worktree and branch.

## Works with

| Provider | Models | Needs |
|---|---|---|
| <img src="docs/assets/claude.svg" alt="" height="20"> Claude | any Claude model, through `claude -p` | Claude Code, signed in |
| <img src="docs/assets/ollama.svg" alt="" height="20"> Ollama | the `:cloud` models your account can launch | a recent Ollama (~v0.23+), signed in |
| <img src="docs/assets/codex.svg" alt="" height="20"> Codex | the models your Codex account can see | the Codex CLI; opt-in |
| <img src="docs/assets/cursor.svg" alt="" height="20"> Cursor | Composer and Cursor's Grok models | the Cursor Agent CLI, signed in; opt-in |
| <img src="docs/assets/antigravity.svg" alt="" height="20"> Antigravity | Google's Gemini models | the `agy` CLI, signed in; opt-in |

- **Windows.** Runs natively, including the dashboard, the status bar and autostart. It can
  optionally run its engine inside WSL instead, so the jobs and their checkouts sit on Linux's
  faster file system while the dashboard and config stay on Windows. See
  [WSL service mode](docs/platforms.md#wsl-service-mode).
- **Linux.** Runs natively.

## Install

The entire `swarm` CLI, engine, hooks, statusline, dashboard, and WSL service run natively in
the Rust binary with **no Node required** (hook command strings are unchanged, so Codex does
not re-trust on upgrade).

With no native binary installed, the hook wrapper never falls back to Node: it reports the
missing binary path and the fix (reinstall the plugin, or rerun its fetch). A `SessionStart`
hook emits that line as a `systemMessage`, a `deny`-posture entry denies with it as the reason,
and an `allow`-posture entry lets the call continue and writes the line to stderr.

An existing install keeps working after a plugin update without re-running `swarm install`:
the resolver copy already on disk forwards to the launcher by its existing route. Re-running
`swarm install` refreshes that copy and drops one Node start from each command. Re-running
`swarm statusline install` once swaps the Node status-bar shim for a native binary copy pinned
to the current state root (re-run after a plugin update to refresh the bar logic).

### The native binary

The launcher is a small native binary, and it is not committed to this repository. The first
session start or hook call after an install or upgrade downloads the asset for the platform —
`swarm-windows-x64.exe`, `swarm-linux-x64`, `swarm-darwin-arm64` and so on — from the plugin's
GitHub Releases, checks its SHA-256 against the release's `SHA256SUMS`, and puts it in the
plugin's `bin/`. A platform the release does not build for is recorded once in the fetch log
and never retried. The tag comes from the installed `bin/release.json`: it is never `latest`
and never the version folder the host cached the install under, so an upgrade keeps taking
the release it shipped with.

The download runs in the background. The hook answers at once and a later call uses the
binary; one fetch starts per minute at most, so an outage costs one attempt a minute however
many hook calls arrive.

If the plugin folder is read-only — a shared or admin-managed install — the binary is
published under `~/.swarm/bin/<key>/swarm[.exe]` instead (`<key>` is a short hash of the install
path), and the wrapper looks there after the plugin's `bin/`. Each attempt appends a line to
`~/.swarm/fetch/<key>/fetch.log`, which names a failed download or a malformed
`bin/release.json`. `SWARM_HOME` moves both directories off `~/.swarm`.

In WSL service mode the distro fetches its own Linux artifact into the service's plugin copy;
the Windows `.exe` is never copied into that tree. A forwarded request carries the plugin's
identity hash and re-syncs a changed copy before it dispatches, so a plugin update takes effect
on the next request, while `swarm service install` is still what restarts the service and
rewrites its unit. A request that arrives before that copy's fetch finishes is served by the
copy's engine; it does not wait for the download.

### Claude Code

```bash
claude plugin marketplace add andrewmaston1988/claude-plugin-marketplace
claude plugin install swarm@andrewmaston1988-claude-plugins
```

Then run `/swarm:swarm setup` in a session. It walks through the config one step at a time
and puts the `swarm` command on your PATH. To do that step by hand, run `swarm install` with
`~/.local/bin` on PATH. It is safe to re-run after every plugin update.

### Codex

Codex can drive swarm too, from the same marketplace:

```bash
codex plugin marketplace add andrewmaston1988/claude-plugin-marketplace
codex plugin add swarm@andrewmaston1988-claude-plugins
```

Open one interactive Codex session first and trust swarm's hooks. Headless Codex jobs skip
hooks you haven't trusted. After upgrading to a release that changes the hook command, trust
swarm's hooks again in one interactive session before dispatching Codex leaves. See
[Codex as a host](docs/platforms.md#codex-as-a-host).

### Cursor and Antigravity

Both are providers: swarm sends jobs to them, and you drive it from Claude Code or Codex.
Install the provider's CLI and sign in. See [Cursor](docs/platforms.md#cursor) and
[Antigravity](docs/platforms.md#antigravity).

### From a clone of this repo

<!-- swarm-bootstrap-exception: the only sanctioned engine-path instruction in the tree -->
Run `plugins/swarm/bin/swarm install` (or `plugins/swarm/bin/swarm.exe install` on Windows) after building or fetching the native binary, instead of `swarm install`.

## First run

1. **Clear your folders.** `/swarm:swarm setup` writes `~/.swarm/config.json`. The one key
   that must be set before anything dispatches is the list of folders allowed to leave the
   machine:

   ```json
   { "allowedRoots": ["C:/personal-projects"] }
   ```

2. **See what you can run.** `swarm models` lists every model your enabled providers can
   launch right now.

3. **Dispatch something small.** Ask your session to *"swarm a read-only sweep: where is
   session expiry enforced, and how are sessions evicted?"*. Approve the plan it shows you,
   then carry on working. The session reads the digest when the run finishes.

4. **Watch it.** `swarm serve --daemon` prints a URL to open on your phone.

## Going deeper

- [Setup and config](docs/setup-and-config.md): every config key, the per-repo guard, and
  the MCP servers and plugins a job loads.
- [Platforms and providers](docs/platforms.md): Windows, WSL, Linux, and setting up each
  provider.
- [Manifests](docs/manifests.md): writing a run by hand, fan-outs, chains and merges, and
  choosing models.
- [Results and recovery](docs/results-and-recovery.md): where results land, follow-up
  questions, resume, stop and clean-up.
- [Grading and cost](docs/grading-and-cost.md): how models are scored, and what a run costs.
- [Dashboard and notifications](docs/dashboard-and-notifications.md): the dashboard, the
  status bar and completion notifications.
- [Command reference](docs/commands.md): every `swarm` command on one page.
