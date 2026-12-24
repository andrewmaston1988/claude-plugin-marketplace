# swarm config — every key, for you

The key reference behind [setup.md](setup.md). It is for you, not the operator: explain a key only
when a stage reaches it or the operator names it.

| Key | Default | What it does |
|---|---|---|
| `allowedRoots` | *(unset)* | Stage 2. The root list for EVERY provider, Claude included. Unset = unconfigured, which dispatches nothing; `[]` = denied on purpose, which is a different refusal. |
| `providers.<name>.allowedRoots` | *(unset)* | Narrowing only — intersected with `allowedRoots`, so it can never add or widen a root. Set it when one provider must be held to less than the default. |
| `providers.claude.enabled` | `false` | Stage 2. The host provider, turned on WITH the roots — governance refuses a provider that has no roots, so a fresh install ships it off and the walk enables it as the roots land. |
| `providers.ollama.enabled` | `false` | Stage 1. Turns the Ollama provider on for dispatch. `false` is the shipped default, so declining an untouched file writes nothing; the probe result leads the question but never flips this on its own. |
| `providers.ollama.url` | `http://localhost:11434` | Ollama endpoint the `:cloud` leaves talk to; pinged before an Ollama run, unreachable = refuse. |
| `providers.ollama.mode` | `env` | `env` = plain `claude -p` with the Ollama endpoint and model injected; `launch` = shell out through `launchCmd`. |
| `providers.ollama.launchCmd` | `ollama launch claude --model {model} -- {args}` | Only in `launch` mode. |
| `providers.ollama.discoverCmd` | `ollama launch claude` | Scraped by the Ollama adapter as a last-resort discovery source. |
| `providers.ollama.catalogUrl` | `https://ollama.com` | Where the Ollama adapter reads the cloud catalogue and recommendations. |
| `providers.ollama.cloudSuffix` | `:cloud` | Which Ollama model names count as cloud tier. |
| `providers.ollama.authToken` | `ollama` | Sent as the API key in `env` mode. Placeholder, not a secret. |
| `providers.ollama.name` | `ollama` | Label only. |
| `providers.ollama.cloud.ollama.enabled` | `false` | Stage 1b. Gates the whole meter: off, `models`/`validate`/`modeFor` never read the cache and the feature is invisible. |
| `providers.ollama.cloud.ollama.cookiePath` | `null` | Stage 1b. Where `ollama-usage --cookie` writes the browser token; falls back to `~/.swarm/ollama-cookie.json` when unset. Never `config.json` itself. |
| `providers.ollama.cloud.ollama.settingsUrl` | `https://ollama.com/settings` | Where the usage fetch reads the meter; a test hook like `quotaUsageUrl`. |
| `providers.ollama.cloud.ollama.costBands` / `valueMargin` | `[2, 5]` / `0.5` | Band edges for `swarm cost`'s 1/2/3 cost band, and the "near the top" margin `swarm perf` allows a gap candidate. Malformed values fall back to the defaults. |
| `providers.ollama.usageTimeoutMs` | `5000` | Bound on the usage fetch; a hung ollama.com times out into the cached reading (banner: `/!\ Fetch Timed Out`) instead of wedging `validate`. |
| `providers.codex.enabled` / `path` / `sandbox` | `false` / `codex` / `workspace-write` | Opt-in Codex app-server provider; model discovery uses `model/list`, and live usage is explicit. |
| `providers.antigravity.enabled` / `path` | `false` / *(unset)* | Opt-in Antigravity CLI (`agy`) provider; unset `path` checks `PATH` then `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows. Native `agy usage --json` quota and Gemini API rate card. |
| `concurrency` | `8` | Ceiling on leaves alive at once (each is a full headless `claude` session). A manifest may run narrower, never wider — asking for more fails `validate`. A rate-limited leaf keeps its slot while it backs off. |
| `timeoutMs` | `3600000` | Per-leaf budget, charged for live loop time only: a loop stall extends the leaf's deadline by at most one extra budget. Past it the leaf is `timeout`, slot freed. |
| `minFreeMemMb` / `valveFreeMemMb` | `2048` / `1024` | Machine headroom, in MB free. Once a leaf is already running, a further leaf does not spawn below `minFreeMemMb` — it parks as `retrying` with `⏸ low memory` and is re-driven once memory recovers (or once nothing else runs at all); the run's first leaf is never gated, so it may spawn below the floor. Below `valveFreeMemMb` the newest running leaf is stopped rather than the whole run dying to an OOM, and never when it is the only one running. `0` disables that half; with `minFreeMemMb` at `0`, no further leaf starts below `valveFreeMemMb` either. A `valveFreeMemMb` above a non-zero `minFreeMemMb` fails the config load. |
| `disable1mContext` | `true` | Stage 7b. `false` gives every Claude leaf the 1M context window by default (a wall-clock lever, ~+45% cost, same quality); a task's own `settings` always wins. |
| `retry.rateLimited` / `retry.backoffMs` | `2` / `30000` | Retries after a rate-limit failure, each wait three times the last, up to 15 minutes, or `backoffMs` if that is longer. Up to a quarter is then added so leaves do not all return at once, so the two default retries wait at most 37.5 and 112.5 seconds, and no tripled wait passes 18 minutes 45 seconds. The leaf keeps its slot while waiting. |
| `retry.spawnError` | `1` | Retries when the leaf process fails to start. |
| `retry.lookupFailed` | `3` | Retries when the leaf's own repository lookup fails, on the same exponential backoff. |
| `resultInlineCap` | `4000` | Between leaves, during a run: when leaf B's prompt says `{{result:A}}`, the engine pastes A's output text into B's prompt before launching B — up to this many characters, then cuts (flagged on the leaf, in `run.log` and the closing block). `{{resultPath:A}}` pastes the file path instead, uncapped; verifiers must use that. Not the digest — the digest reads every result file from disk after the run. |
| `worktreeBranchPrefix` | `swarm/` | Branch prefix for worktree-isolated leaves. |
| `treeRoot` | `null` | Where isolated trees are cut — `<treeRoot>/<project>/<run>/<name>`. Unset = `~/.swarm/.worktrees`. Moving it affects new trees only; an existing run's trees are still found through the records it wrote. |
| `reclaimDirs` | `["target", "node_modules"]` | Git-ignored build dirs removed from every tree a run keeps — at run end, and in `prune` for rows it keeps. Matched by basename at any depth, so `packages/*/node_modules` is covered by one name. Only ignored and untracked dirs are candidates: committed files, uncommitted edits and untracked non-ignored files survive, as does any dir holding a tracked file. `[]` turns reclaim off. With reclaim on, a resumed or `--force` re-run of a tree whose build dirs went builds from cold. Entries must be bare names — a path, `""`, `.`, `..` or `.git` fails the config load. |
| `wsl` | `null` | WSL mode off. Set an object (at least `distro`) to route `validate`, `run`, `ask`, `prune`, `models`, `quota`, `usage`, `mcp` and `plugins` through the WSL service (`mcp` and `plugins` reads forward; `mcp set` and `plugins set` edit the Windows config). Unknown keys fail the config load. |
| `wsl.distro` | *(required)* | The WSL distro the service runs in; a non-empty string. |
| `wsl.port` | `7332` | Port the service listens on, an integer from 1024 to 65535. |
| `wsl.cloneRoot` | `~/code` | Distro path where the service clones repos; must start with `/` or `~/`. |
| `wsl.treeRoot` | `~/.swarm/.worktrees` | Distro path where the service cuts trees; must start with `/` or `~/`. |
| `wsl.overrides` | `{}` | Per-key overrides for the distro's copy of the config: `projects`, `mcp`, `notifyCmd`, `claudePath`. `allowedRoots` is not overridable. |
| `modelDenylist` | `[]` | Case-insensitive substrings; matching models fail `validate` and vanish from `models`. |
| `notifyCmd` | `null` | Stage 6. |
| `quotaPreflight` | `true` | Before dispatch, read usage for every enabled provider with its own credentials; refuse when usage is exhausted. `false` skips every provider's usage preflight, including Codex and Antigravity. |
| `quotaWarnPct` | `80` | Warn once when the worst window is at or past this percent. |
| `quotaCacheSecs` | `300` | How long one usage read is reused. |
| `quotaPatterns` | four strings | Output substrings that classify a failed leaf as quota-hit. |
| `heartbeatSecs` | `15` | Two jobs on one number. The roster is the boxed table the engine prints while a run is live — one row per leaf: state glyph, id, model, elapsed, work tokens, last tool call. It repaints on every leaf event and, so timers and token counts keep moving between events, every this-many seconds — paint cadence for the operator's watch terminal. It is also the engine's liveness signal: it paints a heartbeat file on the same cadence, and `runLiveness`/`status`/`stop` treat a heartbeat older than 3x this value as a dead engine. Raising it slows the roster AND widens the window before a wedged engine is declared dead. |
| `quietWarnSecs` | `60` | A running leaf that has emitted no event (no tool call, no token update) for this long gets `⚠ quiet Ns` in the roster, the statusline and the dashboard. The stall signal — token counts are not. Raise it for models that think in long silent turns. |
| `dashboard.enabled` / `bind` / `token` | `true` / `0.0.0.0` / `null` | Stage 4. |
| `dashboard.port` | `7331` | Listen port; also the firewall rule's port. |
| `dashboard.https` | `false` | Stage 4. Serves TLS on that same port from a CA swarm generates under `~/.swarm/tls/`. On buys a phone app (Chrome mints a standalone one only for a secure origin); on costs the old `http://` bookmarks and every phone's one-time CA install. |
| `dashboard.livenessPollMs` | `10000` | How often the server re-checks which runs are live and tells connected browsers. Two things produce no filesystem event and are only ever caught by this clock: a run finishing (its `summary.json` lands in a path nothing watches) and an engine dying. It also rebuilds file watchers, so one that silently stops delivering recovers instead of leaving the page deaf until a manual refresh. Ticks only while a dashboard is actually open — nothing runs with no client connected. Lower it for a snappier list at the cost of more directory scans. |
| `dashboard.clockMs` / `dashboard.uiPollMs` / `dashboard.usagePollMs` / `dashboard.statsPollMs` | `1000` / `5000` / `60000` / `300000` | Browser-side cadence, handed to the page by the server: the clock that moves elapsed timers, the full-view revalidation, and the usage and stats tabs' own refresh. Nothing runs server-side on these. |
| `dashboard.finishedPerProject` | `10` | How many finished runs each displayed project keeps on the runs list, newest first. A repo and its worktree keys are one group — the cap is per displayed project, not per run directory — and a truncated section header reads `N of M finished`. A `Show all N` row at the foot of an expanded stack fetches that project in full when you want the rest. |
| `dashboard.autoRestartOnUpdate` | `true` | A running daemon hands the port to a shim-started replacement when the installed version moves; `false` reports the mismatch instead — `status` and `doctor` show the running version as stale, `serve restart` applies it by hand. |
| `dashboard.tray` | `true` | Windows only: the tray icon, titled `swarm`, that polls the pid record so it follows the daemon across restarts and re-execs — Open dashboard / Restart / Stop, the running version, and a status line. With `dashboard.enabled: false` it still appears, in its disabled state: `Open dashboard (Disabled)` greyed, `Enable dashboard` in place of Stop. `false` spawns no tray at all. |
| `swarm.always` | `false` | Stage 3. |
| `swarm.workflowNudge` | `true` | One-time "consider swarm" on the first `Workflow` call of a session on an armed machine. |
| `swarm.agentNudge` / `swarm.pruneNudge` | `true` / `true` | The sibling nudges: one on the first `Agent` call of a session, one reminding you to `prune` when finished runs have piled up. `false` silences either. |
| `grading.enabled` | `false` | Stage 7. |
| `display.money` | *(unset = off)* | Stage 7d. `true` adds dollar figures (`$` billed, `≈$… api-eq` estimate) beside the work tokens; a non-boolean fails the config load. |
| `mcp` | `{ "off": [] }` | Stage 7e. Machine-wide servers leaves do not start; absent or empty = every server on. `projects[].mcp.on` turns one back on for a repo's leaves, and a task naming a server's tool turns it on for that one leaf. Names are the CLI's own (`blender`, `plugin:<plugin>:<server>`). |
| `plugins` | `{ "off": [] }` | Stage 7f. Machine-wide plugin ids (`name@marketplace`) leaves do not load; absent or empty = every plugin on. `projects[].plugins.on` turns one back on for a repo's leaves. `swarm@…` is refused. |
| `projects` | `[]` | Stages 7c, 7e and 7f. Array of `{ name, hooks?, mcp?, plugins? }`, at least one key: `hooks.preToolUse` is the repo's own PreToolUse hook for leaves whose repo root basename matches `name` (payload on stdin, exit 0 allows, exit 2 denies with stderr, anything else denies — fail-closed; probed once at `validate`; `"leafGuard": false` opts a task out); `mcp.on` / `plugins.on` list the servers / plugins that repo's leaves get back. |
