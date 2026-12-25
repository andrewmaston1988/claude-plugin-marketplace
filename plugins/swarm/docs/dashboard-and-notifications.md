# Dashboard and notifications

For anyone who wants to watch runs, get told when they finish, or set how readily a session
reaches for swarm.

## Dashboard

A read-only web dashboard over `~/.swarm/output/` (reading the legacy `~/.swarm/runs/` during cutover), built for a phone on your local network. It
has five screens:

- **Overview**: the runs working now, what finished last, and how much of each allowance is left
- **Runs**: every project's runs, newest first. A run opens on its agents in order, with a time
  bar for each. An agent opens on its answer, with its prompt, model, time and tokens. A finished
  run links to its digest and report
- **Models**: which model scored best, overall and for each skill, and which ones finish their work
- **Cost**: what each model costs against how well it scores, one provider at a time
- **Allowance**: what is left with each provider this week and this session

It refreshes itself while a run is live. The Angular 22 TypeScript dashboard is compiled at build time and embedded directly into the single Rust `swarm` binary with no Node.js runtime dependency.

```bash
swarm serve --daemon            # start in the background; prints the URL to open
swarm serve status | stop | restart | enable | disable
swarm serve doctor              # checks port, pid, autostart, version, firewall, tls
swarm serve install-autostart   # start it with Windows
swarm serve uninstall-autostart # remove the Windows startup task
```

Settings live under `dashboard` in `~/.swarm/config.json`: port, bind address, access token
and refresh timings. `/swarm:swarm setup` walks them, and `dashboard.enabled: false` turns
the dashboard off. When `dashboard.token` is set, `/`, `/index.html`, `/manifest.webmanifest`,
`/api/*`, and `/events` require `?t=<token>` (returning 401 otherwise); only compiled static
bundle assets (`.js`, `.css`, `.woff2`) and public brand/logo images (`.svg`, `.png`, `.ico`)
are served without the token because they contain no run or user data.

### A run's own page

A manifest can name an HTML page, a template, that shows its agents' answers in a layout made for
them. The run's screen then has a slider between **Agents** and that page, which updates while the
run is live. `swarm template` prints how to write one; `swarm template --author <file.html>` saves
it in `~/.swarm/templates/`.

The page runs in a sealed frame. It gets the answers of the tasks the manifest names and nothing
else: no access token, no other run, no storage, no network requests. One way out stays open, because
browsers do not let a frame block it: a page written to do harm can send out the answers it was
given over WebRTC. Only save templates from someone you trust.

A saved page never changes, so an old run keeps the page it was started with. Deleting one from the
folder returns its runs to the plain layout, and a manifest that names it is refused, a resume
included, until the same file is saved again; it gets the same name back.

### Rotating the access token

The token is the `dashboard.token` setting in `~/.swarm/config.json`. Change it and restart
the daemon (`swarm serve restart`) so the server requires the new value.

A dashboard installed as an app keeps the manifest it was installed from: its launch URL and
icon URLs carry the token that was current at install time. After a rotation those URLs
answer 401. To recover:

1. Open the dashboard with the new token in a browser: take a URL `swarm serve status`
   prints and append `?t=<new-token>`, URL-encoding the token if it contains reserved
   characters. That page and its manifest carry the new token, so the dashboard loads.
2. Reinstall the app from that URL: remove the old installed app or home-screen icon, then
   install the dashboard again from the new-token URL. The new install captures launch and
   icon URLs carrying the new token.

Until you reinstall it, the old installed app keeps opening with the old token and failing
with 401.

### https — for the phone app

`dashboard.https: true` serves the dashboard over TLS on the same port, using a certificate
authority (CA) that swarm creates for itself under `~/.swarm/tls/`. It is off by default,
because turning it on changes the scheme: old `http://` bookmarks and home-screen icons stop
working.

**Why you'd turn it on.** Chrome only creates a standalone dashboard app (a WebAPK) for a
secure origin. Google's server that builds the app also sets its scope to
`https://<host>:<port>/`, so a plain `http` start URL falls outside that scope and every
launch opens in a browser tab instead of the app. Brave and other Chromium builds can't
create one at all. Over https, Chrome installs the dashboard as an app.

**The CA has to be installed once on each phone, and once on this PC.** Swarm prints both
steps when it starts the daemon, and never does either for you.

- **On the phone:** open `https://<host>.local:<port>/swarm-ca.crt` on the phone and install
  the downloaded certificate as a CA credential. Until it is installed, the browser shows a
  certificate warning and Chrome won't create the app.
- **On this PC:** the daemon prints the command that trusts the CA on the platform it's
  running on. On Windows that is `certutil -addstore -user Root <ca.crt>`, with no admin
  rights needed. On macOS it is `security add-trusted-cert -r trustRoot -k
  ~/Library/Keychains/login.keychain-db <ca.crt>`. This adds swarm's root to the machine's
  own trust store, so the browser here stops warning too.
- **On iOS**, installing the profile isn't enough on its own. You also have to give the
  certificate full trust under **Settings → General → About → Certificate Trust Settings**,
  or the browser warns anyway.

The root is valid for ten years and is **never replaced automatically**, because replacing
it would silently stop every phone from trusting it. To replace it:

1. Delete `~/.swarm/tls/`.
2. Restart the daemon.
3. Install the new root on each phone again.

The root is **limited to local names**. It can only vouch for:

- `.local` names
- `localhost`
- private or CGNAT IPv4 addresses: `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `127/8`

It also can't sign intermediate CAs (`pathlen:0`). So a leaked `ca.key` can't be used to
impersonate a public site on any device that trusts it. The flip side is that the dashboard
only works at those names: a public IP or DNS name is not in the certificate.

When https is on, `swarm serve doctor` reports two more checks:

- `tls`: the certificate is valid and covers the names the launcher prints.
- `tls-host-trust`: this machine trusts the root. It reads `unknown` on anything other than
  Windows, and an `unknown` never fails the check.

## Status bar — the fleet bar

```bash
swarm statusline install   # writes ~/.swarm/statusline.mjs, prints the settings.json block
```

The status bar shows every live run this session started:

```
swarm ▮1 · sweep 3/8 ◐ minimax-m3 (+2 more) 1.2M · ⚠ sweep verify-b quiet 6m
```

- the counts of leaves that are ok, failed and quiet
- the model of the deepest running leaf, with `(+n more)` counting the *other running
  leaves*, not distinct models
- the run's work tokens

It reads `run.log` the same way the dashboard and `swarm status` do. Only runs started by
*this* session show. A manual run with no stdin shows every live run.
`/swarm:swarm setup` offers this install as one of its stages.

`settings.json` points at a shim, `~/.swarm/statusline.mjs`, never at the plugin's cache
path. The shim finds the installed plugin each time the bar is drawn, so plugin updates
never break the bar. The printed block includes `"refreshInterval": 5`. Without it, Claude
Code redraws a status command only when the conversation updates, and an idle bar would stay
stuck on the counts from dispatch time.

## Completion notification

Set `notifyCmd` in `~/.swarm/config.json` to run a command when a run finishes. You can use
the placeholders `{status}`, `{digest}` and `{summary}`. For example, to message yourself
through the slack-bridge plugin:

```json
{ "notifyCmd": "claude-slack notify --message \"{status} — digest: {digest}\"" }
```

Swarm starts the command and doesn't wait for it: it runs detached, its errors are ignored,
and it never affects the run's exit code. In WSL mode, `wsl.overrides.notifyCmd` replaces it
inside the distro.

## The CLAUDE.md nudge

To make offering swarm a habit, add one line to your CLAUDE.md:

```markdown
**When a request decomposes into ≥3 independent bounded leaves**: offer to fan it out via the swarm skill — AskUserQuestion with the draft manifest as the preview — before working inline.
```

## Ultraswarm standing mode

`"swarm": { "always": true }` in `~/.swarm/config.json` gives standing consent. The swarm
skill still goes through its full process (orchestrating-agents, executing-swarms, `models`,
`validate`). It then prints how it arrived at the manifest (partition, block, graph) and
dispatches without asking you through `AskUserQuestion`.

A `SessionStart` hook announces the mode at the start of each session, in one of two forms:

- `[swarm leaves launchable here]`, when any enabled provider's `allowedRoots` covers the
  cwd
- `[cwd outside every allowedRoots — no swarm leaves]`, otherwise

Any provider that can't take work right now gets one line next to that block. The keyword
**`ultraswarm`** in a prompt adds the same block for that session, without the config flag.

## Dispatch nudges

Two `PreToolUse` hooks catch the tools that hand work out without going through swarm.

- **By default they are speed bumps.** Each fires at most **twice per session**, and trying
  the same call again lets it straight through.
- **Under standing mode** (`swarm.always`):
  - The Agent nudge becomes a **hard block with no limit**.
  - The Workflow nudge becomes a hard block only when an alternative provider is set up,
    because without one swarm has nowhere to send the work.
- **In pipeline child sessions** (`CORRELATION_ID`), both stay silent.

| Nudge | Tool | Fires when | Disable |
|---|---|---|---|
| Workflow nudge | `Workflow` | alternative models are available (an enabled provider has `allowedRoots`) | `"swarm": { "workflowNudge": false }` |
| Agent nudge | `Agent` | the call leaves **`model`** unset | `"swarm": { "agentNudge": false }` |

The Agent nudge deliberately does *not* check whether alternative models are available. An
`Agent` call with no `model` uses the session's model. So an Explore agent searching through
filenames runs at Opus prices for work Fable or Haiku does just as well. That cost is real
even on a machine with no alternative provider set up at all. Setting `model` always passes,
in standing mode too: a deliberate single leaf on Claude is a legitimate shape, and the
limit is only spent on calls that genuinely leave the model unset.

The prune and port nudges that tell you when a finished run can be pruned are covered in
[results and recovery](results-and-recovery.md#who-prunes).
