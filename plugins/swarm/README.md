# swarm — run work on other models from inside Claude Code

From one Claude Code session, swarm sends bounded tasks to other providers' models (Ollama
`:cloud`, Codex, Cursor, Antigravity) and to Claude, in parallel. It runs them in the
background and hands back one compressed digest, so your session never takes in the raw
output.

## Why you'd want it

- **Other models, from the session you're already in.** Describe the work once. Swarm writes
  a JSON manifest that names every model and every leaf, and you approve it in one preview
  before anything runs. The leaves can be GLM, MiniMax, Kimi, Codex models, Cursor's Grok and
  Composer, Gemini 4 or Claude, mixed in one run.
- **Breadth and second opinions.** Run the same question past five models, use several
  different models as judges, or try the same task more than once. The aim is answers close
  to Opus quality from alternative models, at interactive speed. One delegated leaf, or a
  chain of leaves on one shared branch, uses the same plumbing.
- **Spend somebody else's budget and context.** Each leaf draws on its own provider's
  subscription and has its own context window. Your Claude session spends only the tokens
  it takes to read the digest. Swarm reads each provider's usage meter before it
  dispatches. Quota walls, rate limits and fallbacks are handled during the run.
- **Data governance, deny by default.** Your organisation may have a data agreement with
  Anthropic but not with other providers. Nothing dispatches until you list the folders
  that are cleared to leave the machine in `allowedRoots`. A task whose working folder is
  outside that list fails validation.
- **A live dashboard.** `swarm serve` puts every run on your phone: the dependency graph,
  each leaf's tokens and current activity, the digests, and a ranking of how well each
  model has done.
- **Durable, recoverable runs.** Results are written to disk. You can resume a run from any
  session, ask a finished leaf a follow-up question with its context still loaded, and
  give each writing leaf its own git worktree.

## What's supported

**Providers**

<p>
  <img src="src/serve/logos/claude.svg" alt="Claude" height="28">&nbsp;&nbsp;
  <img src="src/serve/logos/ollama.svg" alt="Ollama" height="28">&nbsp;&nbsp;
  <img src="src/serve/logos/codex.svg" alt="Codex" height="28">&nbsp;&nbsp;
  <img src="src/serve/logos/cursor.svg" alt="Cursor" height="28">&nbsp;&nbsp;
  <img src="src/serve/logos/antigravity.svg" alt="Antigravity" height="28">
</p>

| Provider | Models | Needs |
|---|---|---|
| Claude | any Claude model id, via `claude -p` | Claude Code signed in |
| Ollama | the `:cloud` models your account can launch | a recent Ollama (~v0.23+), signed in |
| Codex | the models your account can see in Codex | the Codex app-server; opt-in |
| Cursor | Composer and Cursor's Grok models | the Cursor Agent CLI, signed in; opt-in |
| Antigravity | 11 first-party Gemini 4 models | the `agy` CLI, signed in; opt-in |

**Platforms**

- **Windows.** Runs natively and is the reference platform. That includes the dashboard,
  the status bar and the autostart task.
- **WSL.** On Windows, an optional service mode runs the engine inside a WSL distro, so
  leaves and their worktrees live on the distro's ext4 file system. The dashboard, status
  and config stay on Windows. You need systemd, Node 22 or later, git and Claude Code
  inside the distro. See [platforms](docs/platforms.md#wsl-service-mode).
- **Linux.** Runs natively. Setup is the same, with no WSL step.

## Install

### Claude Code

```bash
claude plugin marketplace add andrewmaston1988/claude-plugin-marketplace
claude plugin install swarm@andrewmaston1988-claude-plugins
```

Then, in a session, run `/swarm:swarm setup`. Stage 0 puts the `swarm` command on your PATH.
To do it by hand instead, `swarm install` writes `~/.local/bin/swarm-resolver.mjs`, `swarm`
and `swarm.cmd`. `~/.local/bin` must be on PATH. The command is idempotent, so re-run it
after a plugin update.

<!-- swarm-bootstrap-exception: the only sanctioned engine-path instruction in the tree -->
Working in a clone of this marketplace, run instead: `node plugins/swarm/scripts/swarm.mjs install`.

### Codex

Codex can host swarm as well. It installs from the same tree.

```bash
codex plugin marketplace add <path to this repo>
codex plugin add swarm@andrewmaston1988-claude-plugins
```

Before you dispatch, trust swarm's hooks once in an interactive Codex session. Headless
Codex leaves skip hooks you haven't trusted. For details, see
[platforms → Codex as a host](docs/platforms.md#codex-as-a-host).

### Antigravity

Antigravity is a **provider**: swarm sends work to `agy`. The repo documents no way to drive
swarm from an Antigravity session. Swarm ships an
Antigravity plugin manifest so that its guard hooks run on Antigravity leaves. In WSL mode,
`swarm service install` registers that plugin with the distro's `agy` for you. To set up
the provider, see [platforms → Antigravity](docs/platforms.md#antigravity).

### Cursor

Cursor is a **provider only**: swarm sends work to the Cursor Agent CLI. The repo has no
Cursor plugin manifest, so swarm cannot be installed into Cursor. To set up the provider,
see [platforms → Cursor](docs/platforms.md#cursor).

## First run

1. **Configure.** In a Claude Code session:

   ```bash
   /swarm:swarm setup   # writes ~/.swarm/config.json, explains every key, edits what you name
   ```

   The one key you must set before anything dispatches is the list of folders cleared to
   leave the machine:

   ```json
   { "allowedRoots": ["C:/personal-projects"] }
   ```

2. **See what you can run.** `swarm models` lists the models your enabled providers can
   launch.

3. **Dispatch something small.** Ask the session to "swarm this", for example: *"swarm a
   read-only sweep: where is session expiry enforced, and how are sessions evicted?"*. The
   swarm skill writes the manifest and shows it to you for approval, with every model and
   leaf visible. It then runs the manifest in the background and reads only `digest.md` when
   the run finishes. By hand, the same steps are:

   ```bash
   swarm validate plan.json   # lint, governance and cost check; run refuses a manifest that has not passed
   swarm run plan.json        # execute in the background
   swarm status <resultsDir> --watch
   ```

4. **Watch it.** `swarm serve --daemon` prints a URL to open on your phone.

## Going deeper

- [Setup and config](docs/setup-and-config.md): every config key, the per-repo leaf guard,
  leaf MCP servers and plugins, and what a leaf loads.
- [Platforms and providers](docs/platforms.md): Windows, WSL service mode, Linux, and how to
  set up Codex, Cursor, Antigravity and Ollama.
- [Manifests](docs/manifests.md): fields, the example manifest, `forEach`/`when`/`compute`,
  widening with `workspace`/`integrate`, model discovery, and swarm compared with Workflow.
- [Results and recovery](docs/results-and-recovery.md): the results layout, transcripts,
  `ask`, self-healing, quota, and resume/stop/prune.
- [Grading and cost](docs/grading-and-cost.md): model capability scores, the cost meter and
  rate cards.
- [Dashboard and notifications](docs/dashboard-and-notifications.md): the dashboard,
  https, the status bar, completion notifications, standing mode and dispatch nudges.
- [Command reference](docs/commands.md): every `swarm` command on one page.
