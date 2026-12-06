# swarm setup — a guided walk through the config

Loaded by `/swarm:swarm setup`. The engine path is the one the swarm skill already resolved.

Swarm has one config file: `~/.swarm/config.json`. The shipped `config.default.json` is
**overwritten on every plugin update**, so the operator's own file is the only durable place
for the full picture. This walk materialises every key there, then takes the operator through
the decisions **in stages** — each stage explains one thing, shows the current value, and asks
one question. Nothing is written without the operator naming the value.

**This is a conversation, not a listing.** Do not print the key table at the operator; it is
[config-keys.md](config-keys.md), for you. Say what a stage controls and what the trade-off is, in two or three
sentences, then ask. Skip a stage's question when the operator has already said what they want
for it.

## Procedure

0. **Install**: `swarm install`. Writes `~/.local/bin/swarm-resolver.mjs`, `~/.local/bin/swarm`,
   and — on Windows only — `~/.local/bin/swarm.cmd`; `~/.local/bin` must be on PATH. Skip if the
   command is already available. Re-run after any plugin update to refresh the resolver copy; it
   is idempotent and overwrites the same paths.
1. **Materialise**: `swarm config init`. Creates the file with every shipped key, or
   fills in keys a newer plugin version added; values already set are never touched. Say what
   it did in one line (created / added N / up to date).
   A file written before swarm had `providers` may hold the older `"provider"` and `"codex"`
   keys. `init` folds them into `providers.ollama` / `providers.codex` in the same pass,
   prints the mapping it applied, and leaves the previous file at `config.json.bak`. Values
   do not change. A folded value swarm would refuse makes it write nothing and say which key
   is wrong — fix that value, then re-run.
2. **Read** the file (`Read` on the printed path). You need the current values for every stage.
3. **Walk the stages below, one at a time.** For each: explain, state the current value, one
   `AskUserQuestion` with concrete options. Then the next stage. Never batch the stages into one
   question call, and never ask about a key you have not just explained. A stage may declare an
   ordered sequence of asks (Stage 7e does): walk that sequence in order, one ask at a time.
4. **Edit** the file with the `Edit` tool as each answer lands, keeping JSON types (arrays stay
   arrays, numbers stay numbers, `null` is a real value for `token` / `notifyCmd`). A stage that
   names its own write command uses it instead of `Edit` — Stage 7e's `swarm mcp set`, Stage 7f's `swarm plugins set`.
5. **Close** with what takes effect when: CLI keys on the next call; `swarm.*` at the next
   session start; `dashboard.*` after `serve stop` then `serve --daemon`. If the dashboard
   daemon is running and a `dashboard.*` or `grading.*` key changed, offer to restart it.

## The stages

### Stage 0 — put `swarm` on PATH

The `swarm` command is the only supported way to invoke the engine. `swarm install` writes
`~/.local/bin/swarm-resolver.mjs`, `~/.local/bin/swarm`, and — on Windows only —
`~/.local/bin/swarm.cmd`, and expects `~/.local/bin` to be on PATH. Re-running refreshes the
resolver copy; it is idempotent and overwrites the same paths. Once installed, every later stage
uses `swarm <subcommand>`.

**If `swarm` is not on PATH yet** — the first-run case, and the one thing that cannot go through
the command itself — invoke the engine directly, once. You already hold the authoritative
location: this skill's base directory is printed to you at invocation. Go two levels up from it
to the plugin root, then run the engine under `scripts/` with the single argument `install`.
Never glob the plugin cache and never sort sha directories by name — that is the exact bug this
whole command exists to remove, and it silently picks a stale build.

### Stage 1 — which providers (`providers.<name>.enabled`)

**Probe, show the result, then ask** — and it comes before roots, because asking which roots are
cleared for a provider the operator does not want is wasted.

Nothing is on out of the box — the shipped `config.default.json` has every provider
`enabled: false`. The provider that is activating swarm is the **host**, and it is the one
provider this stage does not ask about: Stage 2 turns it on with the roots, because a provider
with no roots is refused, so enabling it before the roots exist buys a refusal rather than a
dispatch. Everything else is opt-in. When detection cannot say what the host is (no
`SWARM_HOST`, no host marker in the environment), nothing is assumed — every provider is asked
about, host or not. Failing towards asking, never towards enabling.

Ask the engine which host it sees, rather than reading the environment yourself — the same
module the status-line resolver uses, so both agree:

```
node --input-type=module -e "const h=await import('./src/host.mjs');const host=h.detectHost();console.log(host, JSON.stringify(h.hostProviders(host)))"
```

Both one-liners below import by relative path, so run them with the plugin root as the working
directory — the one Stage 0 already located. An absolute path is not an option here: `import()`
refuses a bare `C:/…` (`ERR_UNSUPPORTED_ESM_URL_SCHEME`, received protocol `c:`) and needs a
`file:///C:/…` URL instead. `cd` to the plugin root and the paths just work.

`claude` here means `providers.claude` needs no question in this stage — say that it is what is
running swarm, and that it is turned on in Stage 2 with the roots. `unknown` means ask about
every provider, Claude included.

For each non-host provider, the probe result IS the content of the question, not a preamble to
it. The probe is the engine's own — the same one the run-time preflight uses, not a second
setup-only implementation — so run it through the engine rather than by hand, from the plugin
root that Stage 0 already located:

```
node --input-type=module -e "const p=await import('./src/providers.mjs'),d=await import('./src/default-providers.mjs'),c=await import('./src/config.mjs');console.log(JSON.stringify(await p.probeProvider('<id>',{config:c.loadConfig(),registry:d.defaultProviderRegistry()})))"
```

`<id>` is `ollama`, `codex`, `cursor` or `antigravity`. Nothing else needs passing: `probeProvider` defaults `fetch` to
the global one, which is what makes this runnable as a one-liner. The probe is bounded at ~2s,
so a black-holed endpoint on a corporate network reports a timeout instead of hanging the
conversation on the OS TCP timeout — a setup question that hangs is worse than one that fails.

**Read `probed` before you read anything else.** `probed: false` means the engine has no
preflight for that provider, so there is no evidence at all — ask the question with no probe
line. Never render that as *"answered"*: `detail` is `null` for a probe that passed too, which
is exactly why the field exists. `codex` has no preflight today, so a codex question is always
asked on the operator's say-so alone — unless host detection already answered it above.

```
Ollama — endpoint http://localhost:11434 is unreachable (connect ECONNREFUSED).
  Leave disabled (Recommended)  /  Enable anyway (I will start it later)
```

```
Ollama — endpoint http://localhost:11434 answered.
  Enable (Recommended)  /  Leave disabled
```

```
Codex — no probe available for this provider.
  Leave disabled (Recommended)  /  Enable
```

**A successful probe never enables on its own.** A reachable endpoint is *available*, not
*wanted* — a work machine is exactly the case where the route exists and is off-limits. So the
probe result leads the question; the answer is still the operator's.

Write `providers.<id>.enabled` with the `Edit` tool. `providers.ollama.enabled: false` and
`providers.claude.enabled: false` are the shipped defaults, so declining an untouched file means
writing nothing — the host's `true` is written in Stage 2, with the roots.

### Stage 1b — enable provider capabilities (`providers.<name>.*`)

`:cloud` leaves (ollama) have no availability signal unless swarm can read the account's own
usage meter — otherwise a dead weekly allowance looks identical to a healthy one until a
dispatch wastes it. The shipped cloud meter is Ollama; other providers may expose their own
usage capability, with any live read explicitly opted in. One `AskUserQuestion`,
`multiSelect: true`, options built from the known providers. **Leaving it unticked is a real,
common answer** — swarm still works, Claude-only, with no meter to maintain.

For Ollama's meter:
1. Explain how to get the token: browser devtools → Network tab → any request to
   `ollama.com` → copy the `Cookie` request header. The cookie is a live credential: it
   expires when the browser session does, and expiry is what the meter reports as
   `/!\ Cookie Expired` — a refresh means re-copying a fresh header, not a config change.
   Say also that the swarm store is separate from the operator-side `~/.ollama-usage`
   skill's own cookie: refreshing one does not refresh the other, and the banner names
   the exact file it is talking about.
2. Hand over `swarm ollama-usage --cookie '<value>'` for them to run themselves — it
   writes the cookie to `cookiePath` and immediately prints the current meter as confirmation
   it worked.
3. **Never ask the operator to paste the token into this conversation** for you to write into
   a file — `--cookie` is the only path, so the credential never enters the transcript.
4. Set `providers.ollama.cloud.ollama.enabled: true` in the config with the `Edit` tool. The meter is
   inert until this flag is on, even once a cookie is saved — an operator who ticks the
   provider but whose `--cookie` run fails should still see it correctly report "no reading
    yet" rather than silently doing nothing.

Codex is opt-in under `providers.codex.enabled` and uses its configured app-server command;
its usage reader is explicit rather than a background preflight.

For Cursor, ask whether to enable `providers.cursor.enabled` (shipped off). Install the Cursor Agent CLI and run `agent login` (or set `CURSOR_API_KEY`). Swarm resolves the newest version under `LOCALAPPDATA/cursor-agent/versions` on Windows, or `~/.local/share/cursor-agent/versions` on Linux, and passes `--trust`. Writer leaves that commit need `Shell(git)` in `permissions.allow` in `~/.cursor/cli-config.json` (`{"permissions":{"allow":["Shell(git)"]}}`); swarm never passes `--force`. Discovery seats `composer-2.5`, `cursor-grok-4.5-{low,medium,high}`, `cursor-grok-4.6-{low,medium,high,xhigh}` and `grok-4.7-{low,medium,high,xhigh}`. For its account-wide usage pool, have the operator copy the grok.com Cookie header containing `cursor-csrf-token` and run `swarm cursor-usage --cookie '<value>'` (saved to `~/.swarm/cursor-cookie.txt`; never paste credentials into chat). Under WSL mode install the CLI, sign in and add the `Shell(git)` allow inside the distro.

For Antigravity, ask whether to enable `providers.antigravity.enabled` (shipped off). Install the Antigravity CLI (`agy`) and run `agy` once to authenticate. On Windows swarm checks `PATH` then falls back to `%LOCALAPPDATA%\agy\bin\agy.exe`. Every leaf runs with `--sandbox --disable-slash-commands` in a scheduler worktree (never live checkout). Discovery seats the 11 first-party Gemini 4 ids (`gemini-4-{neon,carbon,hydrogen}-{low,medium,high,xhigh}`, omitting orchestrators and 3P Claude rows). Usage reads natively via `agy usage --json` (5h + weekly Gemini pool; no browser cookie) and pricing refreshes from `ai.google.dev/gemini-api/docs/pricing.md.txt`.


### Stage 2 — where swarm may run at all (`allowedRoots`)

**Every provider is gated, Claude included, and an empty list permits nothing.** Code under a
listed root may be dispatched; anything else fails validation. A swarm-made worktree under `~/.swarm`
is judged by the repo it was cut from. For a non-Anthropic provider the
reason is the data agreement, which may cover Anthropic only. For Claude it is containment:
swarm runs nothing outside its configured roots.

Write ONE top-level `allowedRoots`. It is the default for every provider, so in the common case
that is the whole of stage 1. `providers.<name>.allowedRoots` still exists, but it only ever
NARROWS the top-level list — the two are intersected, so a provider entry can never add a root
or widen one. Reach for it only when a provider must be held to less than the default, and name
the trade-off when you do; for a non-Anthropic provider that is normally the data agreement
being tighter than the machine-wide default.

So this stage is not optional and has no Claude-only fallback — **with no list configured, every
provider dispatches nothing**. Absent is not the same as `[]`: an empty list is the operator
deliberately denying everything, and the two refusals read differently. Do not suggest a root;
the operator names it.

**Claude is enabled here, with the roots.** Once the operator has named at least one root, write
`providers.claude.enabled: true` with the `Edit` tool and say that you did — the shipped `false`
is what keeps a fresh install from refusing every task against a roots list nobody has filled in
yet. If the operator names no root at all, leave it off and say plainly that swarm will dispatch
nothing until they name one; that is a real answer, not a stage left unfinished.

### Stage 3 — standing consent (`swarm.always`)

Every fan-out normally stops at an offer gate: a question showing the manifest, the model
mix and the cost before anything spends. `true` is standing consent to skip that question —
reading orchestrating-agents and executing-swarms, running `models` and `validate` all stay
mandatory, and the session still prints its derivation (file partition, the three legs, the
graph) before the manifest — only the question and the wait go. Ask
whether they want to keep answering the question or trust the ceremony. Mention
`swarm.workflowNudge` only if they ask about Workflow: it is the one-time "consider swarm"
reminder on an armed machine.

### Stage 4 — the phone dashboard (`dashboard.*`)

A LAN web page over every run: live rosters, the run graph, leaf output, digests, and (when
grading is on) the model score tables. Four decisions, asked together as one question with
combined options if the operator is brisk, or one each if not:
- `enabled` — **this answer is an action, not an edit**: run `swarm serve enable` or
  `swarm serve disable`. One write path, shared with the tray, so the file is never touched by
  hand and the answer is observable on its own — neither verb starts or stops anything.
  - **Yes** → `serve enable`, then **offer** to start it now (`serve --daemon`) and read back
    the URL. Starting it unasked is worse than the question.
  - **No** → `serve disable`, then check `swarm serve status` and, if a daemon is still
    serving, **offer** to `serve stop` it. A running dashboard keeps serving until it is
    stopped, so "no" that stops nothing is the same complaint with the sign flipped.
  With it off, `swarm serve` starts no server — and the tray still appears, in its
  `(Disabled)` state, as the way back on.
- `bind` — `0.0.0.0` is reachable on the LAN and Tailscale; `127.0.0.1` is this machine only.
- `token` — when set, every request needs `?t=<token>` (except `/swarm-ca.crt` under https, which a phone must fetch before it trusts anything); bookmark the URL with it. Offer to
  generate one; never invent one silently.
- `https` — **off** (the shipped default) serves plain `http`. **On** serves TLS from a CA
  swarm generates itself, and that is what makes the dashboard installable on a phone:
  Chrome only mints a standalone app (a WebAPK) for a secure origin, and Google's minting
  server rewrites the app's scope to `https://<host>:<port>/`, so a plain-`http` start URL
  falls outside it and every launch opens in a browser tab instead of the app. **What it
  costs**: the URL scheme changes, so existing `http://` bookmarks and home-screen icons
  stop working and have to be re-added, and **every phone has to install the CA once**
  before the browser trusts the certificate. Say both sides before asking — an operator who
  only hears "https" hears "free". On a yes, write `dashboard.https: true`, run `swarm serve restart` (a running daemon
  keeps its old scheme until restarted), confirm the printed URLs are `https://`, and
  expect the CA step below.
`port` is advanced (Stage 8).

Running it: `swarm serve --daemon` (or `serve` to stay in the foreground), and
`serve stop` to end it. `serve status` prints the pid, port, running version and start
time; `serve restart` replaces a running daemon in one step. A running daemon also
upgrades itself — when a plugin update moves the installed version it hands the port to
a replacement started through the shim and exits once that replacement is listening,
unless `dashboard.autoRestartOnUpdate: false` turns the handover into a report.

For "back at login", **run the install and verify it — don't print the command and hope**:
1. `swarm serve install-autostart` — writes a Startup launcher pointing at
   `~/.swarm/serve.mjs`, the same self-resolving shim the status bar uses, so it follows
   plugin updates instead of freezing on the sha-versioned cache dir the install happened
   to run from. `serve uninstall-autostart` removes it.
2. Verify: read the launcher back and confirm its command names the shim, not a
   `plugins\cache` path. A launcher written before this shim existed is pinned to an old
   build and keeps starting it silently; re-running `install-autostart` repoints it.
3. Smoke test: `swarm serve doctor` — one ✓/✗/⚠ line per check: `port` (reachable),
   `pid` (alive), `autostart` (launcher), `version` (current), `firewall` (rule), one
   line per configured provider, and — when the running daemon serves https (its pid record, not config) — `tls` (the leaf
   certificate is valid) and `tls-host-trust` (this machine trusts the root). Read them
   to the operator; a ✗ names its own fix, and ⚠ (the firewall rule is unreadable without
   elevation) is not a failure.

**With `dashboard.https: true`, the CA has to be installed twice — once per phone, once
on this PC.** Swarm prints both steps when it starts the daemon; relay them, and do not
skip the phone one:
- **On the phone** — open `https://<host>.local:<port>/swarm-ca.crt` on the phone and
  install the downloaded certificate as a CA credential. Until it is installed the browser
  shows a certificate warning and Chrome will not mint the standalone app.
- **On this PC** — the daemon prints the host-trust command for the platform it is on
  (on Windows: `certutil -addstore -user Root <ca.crt>`, no elevation needed; on macOS:
  `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db
  <ca.crt>`). Swarm prints it, never runs it. Say what it does before handing it over:
  it adds swarm's root to the machine's own trust store, so this browser stops warning.
  `swarm serve doctor` then reports `tls-host-trust: pass` on Windows; off Windows that
  row is `unknown`, which never fails the run.

The CA lives in `~/.swarm/tls/` and is **never rotated automatically** — rotating it would
silently untrust every phone. To rotate it, delete `~/.swarm/tls/` and restart the daemon,
then install the new root on each phone again.

### Stage 5 — the status bar (settings.json `statusLine`)

The plugin ships a status bar for Claude Code's bottom line: every live run THIS session
launched — done/total, a live symbol, the models seated on running leaves, work tokens, and a
yellow flag on a leaf quiet for over five minutes. Zero model cost. It cannot live in the
swarm config: Claude Code reads `statusLine` from `~/.claude/settings.json` only. Ask
whether they want it. On yes:
1. `swarm statusline install` — writes `~/.swarm/statusline.mjs`, a shim that
   resolves the installed plugin on every paint (so plugin updates never break the bar), and
   prints the exact `statusLine` block.
2. Put that block into `~/.claude/settings.json` with the `Edit` tool, **in place** — never
   tmp+rename (the file may be a symlink) — replacing any existing `statusLine`. Say that
   `/model` and `/effort` reserialise settings.json from the copy taken at session start,
   so an edit made mid-session can be reverted by them: the safe moment is the start of a
   session, or right before ending this one.
If settings.json already has a `statusLine`, the harness runs ONE command per bar: offer to keep theirs, switch to this one, or point settings at a wrapper script of their own that prints both.

### Stage 6 — telling the operator a run finished (`notifyCmd`)

Runs take minutes and the operator walks away. `notifyCmd` is a shell command fired at the
end with `{status}`, `{digest}` and `{summary}` substituted — the slack-bridge plugin's
`claude-slack notify --message "{status} — {digest}"` is the usual shape. `null` = nothing.
Ask whether they want a ping and, if so, through what.

### Stage 7 — grading the models (`grading.enabled`)

After a run, the session can grade each leaf's model on adherence, handoff, truthfulness,
depth and any capability it stressed; grades accumulate in `~/.swarm/model-scores.jsonl`,
`swarm perf` ranks them, and the dashboard's Performance page draws them. It costs a grading
pass per run. Off (the shipped default): no run asks; with no graded record, seat from the `swarm models` descriptions, and the
Performance page is disabled. Worth turning on once the operator runs alternative models
often enough for the numbers to mean something. Ask.

### Stage 7b — the leaf context window (`disable1mContext`)

Every Claude leaf can run at the standard 200k context window or the 1M window. Measured on
one plan, byte-identical prompts, sonnet, list prices: the 1M window bought no quality
difference and zero compactions but cost ~45% more ($83.39 vs $57.60) — it is a wall-clock
lever, not a quality one. `true` (the shipped default) keeps every leaf at 200k; `false` gives
every Claude leaf 1M by default. Either way, a task's own `settings` key always wins, so a
manifest can opt one leaf in (or out) regardless of this default. Ask whether they want to pay
more for fewer compactions and faster walls, or keep 200k as the default.

### Stage 7c — the leaf guard (`projects`)

`projects` lets a repo ship its own PreToolUse hook for the leaves that run under it: a
command the repo owns, run before every tool call in such a leaf with the PreToolUse payload on
stdin. Exit 0 allows, exit 2 denies with the script's stderr as the reason; any other outcome
also denies, naming the failure (fail-closed — a guard that silently stops applying is worse
than one that blocks). Each distinct guard is probed once at `validate`, so a broken script
fails the manifest before anything spends.

One entry per repo, named and matched by that repo's directory name. Each entry is
`{ name, hooks?, mcp?, plugins? }` — at least one of the three keys:

```json
{ "projects": [{ "name": "myrepo", "hooks": { "preToolUse": "python scripts/leaf_guard.py" } }] }
```

`mcp` and `plugins` are the other keys: `{"name": "rts-mobile", "mcp": {"on": ["blender"]}}` gives
that repo's leaves a server (or, under `plugins.on`, a plugin) back from the machine-wide off
list. Stages 7e and 7f write them and nothing here does; an entry with none of the three is refused.

Uses are whatever a PreToolUse hook can express over the payload — keep builds out of lanes,
fence writes to a directory, block installs or pushes, require a marker on edits to certain
files. `name` is matched against the basename of the task's repo root (case-insensitive on
Windows); a task opts out with `"leafGuard": false`, the only accepted value. Ask whether the
operator has, or wants, a guard script for any repo they run leaves in; if not, leave `projects`
empty — nothing fires and every leaf runs as before.

### Stage 7d — dollar figures (`display.money`)

Beside every work-token headline swarm prints what the run cost in the seat's own unit: a `:cloud`
leaf as a `% of week` share, which needs no setting. `display.money` adds dollars: `$` for a
leaf billed on a real API key (on the run's closing `tokens:` line; the roster and dashboard show
it as `≈$… api-eq`), `≈$… api-eq` for a rate-card estimate — never a subscription charge. Off (the shipped default): no `$` anywhere. Ask; write `"display": {"money": true}` only
on a yes, and leave the key out on a no.

### Stage 7e — leaf MCP servers (`mcp`)

Every Claude and Ollama leaf starts every MCP server this machine knows, and each one is a
process tree the leaf owns: `blender` alone is five processes (`uvx` → `uv` → `mcp-for-blender`
→ `python` → `python`), and the slack-bridge server registers every leaf with the operator's
Slack daemon. Nothing is off unless it is put on this list — the shipped default starts
everything. This stage asks what leaves should NOT start, then which repos get one back.

1. `swarm mcp list --json`. It health-checks each server — briefly starting the stdio ones —
   so it takes a second or two. `servers[].off` is today's state; `repos[]` is the repos leaves
   have run in, newest first, each already carrying the servers it turns back on.
2. **"Leaves start every server below unless you turn it off here — which should they NOT
   start? Anything you turn off can be turned back on for specific repos in the next step."**
   One `AskUserQuestion`, `multiSelect: true`, one option per server: the label is the server
   name, the description its target and "on today"/"off today". Four options per question, up
   to four questions in the call; past 16 servers, list them in prose and take names as text.
   **An empty answer is a real answer: everything stays on.**
3. **Only if something is off**, one question — **"Do any other repos get the turned-off tools?"**
   — naming the servers just turned off. No → step 6.
4. **Yes → which repos.** One `multiSelect` over the listing's `repos`: label is the repo name,
   description is what it turns on today, or "defaults only". Four per question; the automatic
   "Other" takes any repo name the listing does not carry.
5. **Per chosen repo:** **"Which of the turned-off tools do `<repo>`'s leaves get?"** One
   `multiSelect` per repo, listing only the servers turned off in step 2 — up to four repos per
   call.
6. `swarm mcp set --off <the complete off set> --repo <repo>=<servers>` — one `--repo` per
   chosen repo, e.g.

   ```
   swarm mcp set --off "blender,plugin:slack-bridge:slack-bridge-remote" --repo "rts-mobile=blender"
   ```

   The command is authoritative: a repo you do not pass loses what it had, and an off name you
   do not pass is turned back on — always pass the complete answer, which the listing just gave
   you. It prints the table of what each repo's leaves start; show it. A manifest task can still
   name a tool (`mcp__blender__execute_blender_code`) to give one leaf that server without
   touching config, so no repo needs `mcp.on` just to unblock a single leaf.

### Stage 7f — leaf plugins (`plugins`)

Every Claude and Ollama leaf loads every enabled plugin: skill listings, SessionStart text and
hooks land in its context before it reads the prompt. `plugins.off` lists plugin ids
(`name@marketplace`, as `claude plugin list --json` prints them) leaves do not load;
`projects[].plugins.on` gives a repo's leaves one back. Nothing is off unless listed, and a plugin
installed later stays on until this stage is re-run.

Walk Stage 7e's steps 1–6 with plugins for servers: `swarm plugins list --json`, the off
question, **"Do any other repos get the turned-off plugins?"**, then
`swarm plugins set --off <the complete off set> --repo <repo>=<plugins>` (one `--repo` per chosen repo).

**An empty answer is a real answer: everything stays on.** `set` is authoritative, like
`swarm mcp set`. It refuses `swarm@<marketplace>` (never offered: its leaf guards are plugin hooks
keyed on `SWARM_LEAF`), and a plugin off for a repo whose `plugin:<name>:*` server is on, naming
both fixes — give the plugin back to that repo, or turn the server off (`swarm mcp set --off …`).


### Stage 7g — WSL mode (`wsl`), when a distro exists

This stage is for Claude Code running on Windows. Inside a distro (`WSL_DISTRO_NAME` is set),
or on any other non-Windows host, skip it and say nothing about it: swarm already runs natively
there, and the setup above is all it needs.

Run `wsl.exe -l -q`. No distro listed → skip this stage and say nothing about it.

A distro listed → explain: **"WSL mode runs swarm's engine inside `<distro>`. Leaves run there,
and their clones, trees and run dirs go on its ext4. Code and results move over git through the service, and Windows reads run dirs through it. Windows keeps the dashboard, status and config. The
distro needs systemd, Node 22 or later, git, and Claude Code signed in; Ollama and Codex leaves need their own
install there."** Then one `AskUserQuestion`:
**"Run swarm's engine in `<distro>`?"** — "Yes, set up WSL mode" (steps 1–4) or "No, stay on
Windows" (nothing written).

1. `Edit` `~/.swarm/config.json` to add `"wsl": { "distro": "<name>" }`, keeping every other key.
   Do not set `overrides`; `port`, `cloneRoot` and `treeRoot` take their defaults.
2. Install the tooling in the distro, for every provider enabled in Stage 1 — leaves run there, so
   a Windows install does not count. Check each first (`wsl.exe -d <distro> -- bash -lc '<tool> --version'`)
   and install only what is missing. Do every install that needs no sudo yourself; ask before
   running any remote install script (Ollama's, Cursor's), naming its URL. Hand the operator only
   the `sudo` lines and the sign-ins, and copy them to the clipboard:
   - **Claude Code** — `claude`, then `/login` (always; leaves and the digest need it).
   - **Ollama** — `sudo apt-get install -y zstd` first (the installer refuses without it),
     then the official installer, `curl -fsSL https://ollama.com/install.sh | sh` (a
     `sudo` line: it sets up the system `ollama.service`, which starts with the distro);
     sign-in `ollama signin` for `:cloud` models.
   - **Codex** — `npm i -g @openai/codex` under a user npm prefix; sign-in `codex login`.
   - **Cursor** — its install script puts the CLI under `~/.local/share/cursor-agent`; add the
     `Shell(git)` allow to the distro's `~/.cursor/cli-config.json`; sign-in `cursor-agent login`.
   - **gh** — only when leaves open PRs; sign-in `gh auth login`.
3. `swarm service install`. It prints the linger command if it needs a password — show that
   command to the operator and wait for them to run it. Never print or echo the token in
   `~/.swarm/wsl-token`.
4. `swarm service doctor`. Every check must print `ok`. For each `FAIL`, quote its detail line — if it
   names a fix, show that fix; either way, stop there and do not run anything unasked.
5. Optional sandbox, only when the operator asks for it (not part of the one question above): turn
   automount off. Hand the operator the `sudo` edit that sets `enabled = false` under `[automount]`
   in `/etc/wsl.conf`, and copy it to the clipboard; then `wsl --shutdown` from Windows, and re-run
   `swarm service doctor`. It reports `automount-off` as informational, never as a `FAIL`.

### Stage 8 — advanced, only on request

Say once: "the remaining keys are tuning — timeouts, retries, concurrency, quota thresholds,
display cadence, provider plumbing. Want any of them?" If yes, explain only the ones named,
from [config-keys.md](config-keys.md). If no, close.

## Common mistakes

- **Printing the key table at the operator.** Observed 2026-09-05: a session dumped every key
  with its value in one message and then asked four questions at once — "you just bombed me
  with a list of settings without telling me what they do". Stages, one at a time.
- **Editing `config.default.json`** — lost on the next plugin update. Only `~/.swarm/config.json` persists.
- **Setting a key from a remark** ("I suppose C:/code is fine") — ask, then write what the operator said.
- **Skipping `config init` after a plugin update** — new keys stay invisible; the engine still uses their defaults, but the operator never sees them.
- **Adding a root to `allowedRoots` that is not cleared to leave** — for a non-Anthropic provider the gate exists for the data agreement; explain that before asking.
