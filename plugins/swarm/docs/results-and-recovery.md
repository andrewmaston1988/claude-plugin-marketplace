# Results and recovery

For anyone reading a run's output, following up on a leaf, or recovering a run that stopped,
hit quota or left worktrees behind.

## Results layout

```
<resultsDir>/                # RESULTS ONLY — default ~/.swarm/output/<encoded-repo-toplevel>/<stem>-<n>/,
                             # outside the repo; a run's leaf trees live under `treeRoot` instead
  manifest.json              # the effective plan at dispatch (args substituted) — runs record their own intent
  results/<id>.json          # { id, model, ok, exit, durationMs, tokens?, costUsd?, numTurns?, sessionId?, prompt?, cwd, allowedTools, output?, outputJson?, citations?, worktree? }
                             # a structured leaf stores its answer once in outputJson; output is omitted
                             # when it would be byte-identical to JSON.stringify(outputJson), and readResult
                             # rebuilds it from outputJson. A pretty-printed or prose-wrapped answer keeps
                             # its own output.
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
  wsl.json                   # WSL-mode runs only — { host, pathMap }: where the run executed and the clones
                              # it used; written when the run starts
```

`swarm report <resultsDir>` renders a run's `digest.md`/`report.md` as
`digest.html`/`report.html`. Use it to fill these in for older runs.

The log of ports already taken is append-only and lives outside the run dir, at
`~/.swarm/taken/<encoded-repo-toplevel>.jsonl`. When it grows past 1 MB, the previous log
is moved to `.jsonl.1`. Prune uses those records only as evidence that a lane was taken
into a branch and later landed on the default branch.

**Trees are scratch space and live outside the run dir.** A writer's tree goes to
`<treeRoot>/<encoded-repo-toplevel>/<run>/<name>`. `treeRoot` comes from config and
defaults to `~/.swarm/.worktrees`. `output/` is data — the run records below — and
`.worktrees/` is scratch you can delete at any time; a pre-upgrade run record still under
`runs/` is read alongside `output/` during cutover. A run dir therefore holds only results
and these records (plus `wsl.json` in WSL-mode runs), so deleting the scratch root can
never lose history. `trees/<name>.json` records where each tree is. Runs from before this
change keep their trees in the run dir until they are pruned.

Leaves are dispatched with `--output-format stream-json`. If a provider emits plain text
instead, swarm still works: the raw stdout becomes `output`, and the token columns stay
empty.

## Moving an old home: `migrate-home`

`swarm migrate-home` moves the pre-upgrade stores into the current layout: `runs/` →
`output/` and `worktrees/` → `.worktrees/`. It is a rename when the destination is absent
and an entry-by-entry merge when a post-upgrade dispatch already created it. Nothing is
copied or recursively deleted, each root reports `already migrated` on a re-run, and a run
after a partial failure finishes the move.

The command holds `.migrate.lock` at the swarm home for the whole move and refreshes it, so
a mover on another host is not judged dead mid-inventory. While the lease is live, `run`
and `ask` refuse rather than start inside a root that is being renamed. A crashed mover's
lease is taken over only after its host is proven gone or its lease has aged out.

It refuses, moving nothing, when:

- **a run dir has a live engine** — `swarm stop <resultsDir>` first. If a reused pid keeps
  the claim alive, follow [one engine per results dir](#one-engine-per-results-dir) and
  delete `<resultsDir>/engine.lock` by hand.
- **a tree is still registered under the old tree root** — `swarm prune <resultsDir>` is
  the remedy; the refusal prints the exact `git worktree remove` for a registration no run
  can claim.
- **both `runs/<project>/<run>` and `output/<project>/<run>` hold a real run** — inspect
  each with `swarm status`, preserve both histories, pass the intended directory
  explicitly, and reconcile the duplicate. An unstarted skeleton is treated as the empty
  side; its `bases.json`, `manifest.json` and startup-only `run.log` are preserved in the
  surviving run dir.

On a shipped config (`"wsl": null`) the command is local-only and prints `local-only (no
WSL service configured)`. With a `wsl` block it drives the distro half once: the service
must be idle (`/health` reports `live: 0`), the service store is re-keyed to the moved
spellings, and the distro-local `runs/` and `worktrees/` are moved under their own lease.
`swarm migrate-home --distro --requester-home <winHome>` is the manual form the Windows
half runs.

### Which tree a leaf used

The tools a leaf has decide this; see
[manifests → where a leaf runs](manifests.md#where-a-leaf-runs) for the details and the
`workspace` and `branch` keys. A writer's branch is `swarm/<run>/<id>`.

## Reading the live roster

Stdout redraws a snapshot of the roster on every state change and every heartbeat
(`heartbeatSecs`, default 15). Each row shows a status glyph, the id, the model, the
duration and the work tokens, with a footer of counts.

**Tokens.** Every token headline counts work tokens: input + output + cache writes. That
applies to the roster, the footer, the `tokens:` line, `swarm ask`, the dashboard and the
status bar. Cache reads are never a headline, because a re-read prompt prefix grows with
turns × context, not with the work done. They appear only as a labelled `cache read`
breakdown: on the `tokens:` line, in `swarm ask`, and in the dashboard's leaf panel.

**Cost.** Next to its work tokens, each leaf is priced in its own unit, and different units
are never added together:

- A `:cloud` leaf shows `% of week`: its requests × the meter's points per request.
- A dollar figure appears only with `display.money: true`:
  - `$` when the leaf was billed on a real key. This shows only on the closing `tokens:`
    line; the roster and dashboard have no bill to read, so they show it as `≈$… api-eq`.
  - `≈$… api-eq` when it is a rate-card estimate.
  - Never a subscription charge.
- Without `display.money`, no `$` appears anywhere.

**Running rows** show the leaf's latest tool call. A leaf that has been silent for longer
than `quietWarnSecs` (default 60) shows `⚠ quiet Ns` instead.

**Failures and resume.**

- A failed task blocks its dependents, but independent branches carry on.
- Running `run` again resumes (preview, then `--confirm`): `ok` work is skipped and
  `rate-limited` work retries.
- An `ok` leaf runs again, cold, when something it depends on runs again. Its old result stays on
  disk, marked `stale`, until the new one replaces it. A stale leaf can be edited like an
  unfinished one.
- A Claude leaf that runs out of StructuredOutput retries is recorded as `failed`. It gets
  no retry within the run and no switch to its `fallbackModel`.
- A leaf whose saved result is `ok` has finished. On resume it never feeds its provider's
  preflight or the exhausted-usage check. If its definition changed, `run` refuses — no
  `--force` or `--redo` past it. `swarm ask` for a wrong answer; a new `resultsDir` or
  renamed manifest for a new definition. If an unchanged finished leaf re-runs and ends
  `quota` or `rate-limited`, it keeps its `ok` result (run.log `kept-ok-on-quota`) and does
  not switch to its `fallbackModel`. `--force` redoes an unchanged finished leaf cold.
- `--redo <id>[,<id>...]` (repeatable) redoes only the named leaves cold — no session resume,
  no kept-ok result — and every task downstream of them; all other `ok` work is reused. An id
  the manifest does not have, or `--redo` with `--force`, is refused before anything runs.
- In WSL mode a task's paths sit under a snapshot cut fresh on every dispatch. The key
  ignores that snapshot's id, so a resume reuses finished leaves. A result keyed before
  this change still matches.

`swarm status <resultsDir>` shows the same roster without changing anything; add `--watch`
for a live redraw (`--interval <secs>`). If the engine has been silent past the staleness
window, every `running`/`retrying` row is relabelled `interrupted` and the view adds
`⚠ engine dead — no heartbeat since <iso>`, so a crashed engine reads as dead, not quiet.
When only `engine.lock` is there — the logless window a run opens in — the same liveness
and heartbeat checks a takeover makes decide whether it says `starting`, or names an
engine gone without writing `run.log`, whose stale claim a re-run takes over.

`swarm wait <resultsDir> [--timeout <secs>]` blocks until the run settles. Its exit code
says how:

| Exit | Meaning |
|---|---|
| 0 | the run finished cleanly |
| 1 | a leaf did not finish `ok` |
| 2 | the engine died |
| 3 | the wait timed out |

A forwarded wait adds one rule: when the settled run's record cannot be validated, no
branch is handed back, the refusal is named on stderr, and the exit is 1 — the same
failure a failed branch fetch gives the engine's clean exit.

## One engine per results dir

A results dir is owned by one engine. `run` and `ask` claim it (`engine.lock`) before they
start, so a second engine is refused, even with `--force`, rather than having two engines
drive the same leaf. The claim is released when the engine exits, including through
`stop`. An engine that crashes leaves its claim behind, and the next `run` clears it with
no manual step, once the owning pid is dead *and* its heartbeat is stale. If the recorded
pid is alive but isn't a swarm engine (the pid was reused), the claim is never cleared
automatically: delete `<resultsDir>/engine.lock` while no engine is running.

The lock line is `<iso> <pid> <host>`, where host is `win32:<hostname>` or `wsl:<distro>`.

- An owner on this host is judged by its pid and heartbeat, as above.
- An owner on another host is never checked by pid, because a pid means nothing across the
  Windows/WSL boundary. It counts as stale only when both its heartbeat (if it has one) and
  its lock are older than the liveness limit: 3 × `heartbeatSecs`.

## Stopping a run

`swarm stop <resultsDir>` asks a live engine to stop and waits for it to do so. A stop, a
timeout, the low-memory valve and the end of a run all kill every process a leaf started,
including processes left behind by a shell that exited, so the run's worktrees prune
cleanly.

- **Recorded processes.** Each leaf's pid and lifetime are recorded in `run.log`
  (`leaf-spawn`, `leaf-settle`), so stopping a dead engine kills them too.
- **Windows.** On each heartbeat, swarm takes one background process listing and logs a
  leaf's new child processes as `leaf-tree`. Stopping kills the leaf, its live child
  processes, and the processes `leaf-tree` recorded. Each process's creation time must still
  match, so a process that reused a pid is left alone.
- **Environment marker.** Every leaf also carries `SWARM_LEAF=1` and a `CORRELATION_ID`
  (`swarm:<run id>:<task id>` unless the caller set one), which its child processes
  inherit. A process born during the leaf's lifetime that carries both is killed, so a Git
  Bash `node … &` that the process listing never saw still dies.
- **No git location variables.** `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`,
  `GIT_COMMON_DIR` and `GIT_OBJECT_DIRECTORY` are removed from every leaf's environment,
  so a test that runs `git init` in a temp dir can't write into the real repo. For the
  same reason the leaf guard refuses a git `!` alias (`git -c alias.t='!…'`,
  `git config alias.t '!…'`) in every leaf, whether or not the project has its own guard.
  Git exports those variables to a `!` alias's shell.
- **What is left alone.** A process whose environment can't be read, and a leaf that clears
  its environment, are judged by the parent/child rules alone. A process left behind with
  neither a record nor the marker is not touched.
- **The leaf's lifetime** ends at its settle. Failing that, it ends when its engine
  instance ended, or failing that, at the last heartbeat plus two. The end of a run records
  `leaf-settle` for each leaf it kills.
- **If the process listing fails**, swarm kills only the leaf process itself and says which
  leaves' child processes may still be running.

## Kept worktrees and `prune`

`worktreesKept` in `summary.json` has one entry per shared group.

**When a branch counts as landed.** A branch is landed when deleting it loses nothing:

- some ref outside `swarm/` still contains its tip, or
- merging it into the default branch or the live checkout changes no file at the base's tip
  or in the newest 20 first-parent commits that touched the branch's files.

This covers squash, rebase and ordinary merges. Recognising a squash needs git 2.38 or
later. On older git, only reachability and patch matching decide.

A lane ported into a branch other than the default also counts as landed once that branch's
work is proved on the default branch, even if later review edits rewrote the lane's lines. A
branch that was pushed but not merged does not count.

Without `--force`, the engine never resets a branch that has not landed. `--force` resets each
worktree once, when the first leaf uses it, and discards any commits on its branch that have not
landed. The tree an `integrate` step merges into is reset too, unless it was left mid-merge: that
one is kept, and the step refuses to run.
If a `--force` run stops before a leaf launches, that leaf's worktree was not reset: repeat
`--force` to reset it.

`swarm prune <resultsDir>` deletes at once, so run `--dry-run` first to preview. It is not
the way to reset a run. It removes each kept tree with its branch, plus every branch of the
run that no tree holds, all with `git branch -D`. A branch a task named explicitly is removed
only with its tree. Push it under a name outside `swarm/`, or merge it, before pruning. Prune
never destroys results.

There is no option to detach a branch. To keep a remote copy, push the branch under a name
outside `swarm/`, because `origin/swarm/…` never counts as landed. Prune refuses a live run.

Work that has not landed is kept and named, not refused. Every row with unlanded commits or
uncommitted changes stays, is named on stderr with its counts, and the command exits 1. A
later prune takes the rest once its work lands. `--dry-run` previews which rows would go and
which would stay, and removes nothing. `--discard-unlanded` destroys the blocked work too,
whether or not the branch landed.

### Reclaiming build dirs

A kept tree still holds its work, but its build output is not that work. Swarm removes the
git-ignored build dirs named by `reclaimDirs` (default `["target", "node_modules"]`) from
trees it keeps, at two points:

- **At run end**, after `summary.json` is written, for every tree the run still has. That
  covers a run that finished or was stopped, so a paused run does not sit for
  days holding gigabytes. An `ask` pass is the exception: it re-enters an already finished
  run over the same trees, frees nothing new, and could delete a dir the operator has since
  rebuilt. A run that throws or crashes writes no summary and skips this; the next
  `swarm prune` reclaims its trees instead.
- **In `swarm prune`**, for every row it keeps because that row's work has not landed or is
  dirty. The tree and its branch stay; only the named build dirs go. `--dry-run` names what
  it would reclaim and removes nothing.

Only a directory git reports as ignored and untracked is a candidate, and only when its
basename is on the list. Committed files, uncommitted edits and untracked files git does not
ignore are never touched, and neither is an ignored dir that holds a tracked file. Ignored
content the list does not name, such as `.env` or `dist/`, survives. A link is removed as a
link, never followed: on Windows git lists a top-level `target` junction as a directory, so
it is reclaimed and the cache it points at is left intact.

Run-end reclaim appends a `reclaimed` event to `run.log` with the paths and bytes, or
`reclaim-failed` on an error; neither changes the run's outcome. Prune prints
`reclaimed <size> from <row>`, or `could not reclaim <row>: <reason>` to stderr.

`"reclaimDirs": []` turns reclaim off. With reclaim on, a resumed or `--force` re-run of a
kept tree builds from cold.

### When prune is blocked

**A leftover `<x>.lock` file.** When a git process is killed it can leave a lock behind, a
`packed-refs.lock` for example, and git then refuses the removal. Prune reads git's refusal
and names:

- the lock, with its size and age
- whether a git process is running on this host

It never removes the file itself. An empty lock more than a minute old, with no local git
running, is left over from a git process that stalled. The check only sees this host,
though, so make sure every git process has stopped before you remove the lock and prune
again.

**A locked tree.** A kept tree locked with git's own `initializing` reason, which is what a
killed `worktree add` leaves, is removed with the double force that overriding it takes. Any
other lock, and any lock prune couldn't read, keeps the tree. The failure names the lock's
reason and prints the `git worktree unlock "<path>"` command that frees it, so you can
decide.

**A tree that lost its `.git` link**, which a prune that failed part-way can leave, is
measured by its branch in the repo the run recorded, never by whatever repo encloses that
directory.

- An empty leftover is cleared along with its row. Under `--dry-run` it says `would clear`
  and removes nothing.
- A leftover that still holds files is kept and named for you to remove by hand, even under
  `--discard-unlanded`, because git can't say whose files those are.

### Who prunes

`swarm status --mine` lists this session's finished runs that still hold worktrees. The
session that dispatched a run takes what it needs from each finished run once its work has
landed (merged) or been taken (pushed, or merged into your branch). It then prunes the run
with `swarm prune`, without asking the operator.

Each kept row says why it was kept:

- its work landed nowhere prune can see, including a detached HEAD
- it has uncommitted changes
- git couldn't make a measurement

Land, take or commit that work before you try again. Never pass `--discard-unlanded` unless
the operator has decided the work can be lost.

The per-turn nudge hook (Claude: `UserPromptSubmit`; Codex: `Stop`) names each finished run once, in one line counting this session's worktrees and other sessions'. The port nudge (`PostToolUse` and `PostToolUseFailure`, on `Bash` and `PowerShell`) fires straight after any command that can move HEAD, and names a finished run only when every branch has landed and every tree is clean under the same check: this session's runs, plus any run whose branch a command named. It measures from the porting checkout's HEAD, so a cherry-pick or replay onto a feature branch counts while the proof is still there. It prints the `cd "<porting checkout>" && …` form, because `swarm prune` takes that same base from its own cwd. A porting checkout on a detached HEAD or on a `swarm/` branch is never a base, and a run that has only partly landed gets no message. The setting `"swarm": { "pruneNudge": false }` silences both nudges.

## Transcripts hold no image bytes

A vision leaf reads images. Without this filter, every image it read would land in
`results/<id>.log` as a base64 block, which is most of a vision run's disk use. Each block
is rewritten as it is written:

- The block itself, its position and its media type stay.
- `data` becomes `"[stripped]"`, next to the decoded `bytes` and the `sha256`, so the image
  can still be matched back to its file.
- A `data:image/…;base64,` string is replaced the same way, however deeply it is nested.
- The Read tool returns the image a second time, in its own
  `tool_use_result.file.base64`, keeping `type`, `originalSize` and `dimensions`. That copy
  gets the same `bytes` and `sha256` fields in place of its data.

Nothing that reads a transcript needs the bytes: coverage reads the Read calls, and grading
reads the model's words. A codex `aggregated_output` is left exactly as it was, because
coverage measures its lines. A line with nothing to strip, or one that doesn't parse, is
written back exactly as it arrived.

`swarm compact <path> [--dry-run]` applies the same rule, line by line, to transcripts
already on disk.

- **What it finds.** The path can be a results dir, a run dir or a whole output root (the
  legacy `runs/` root too). Files are found by their shape at any depth:
  `<run>/results/<id>.log`, plain or `.log.gz`, and never `*.ask.log`.
- **Safe writes.** Each file is written to a `.tmp` file next to it and then renamed, so an
  interrupted write can never leave half a transcript.
- **Live runs.** A run the shared liveness rule reports as alive is skipped, and named.
- **Compressed logs.** A `.log.gz` becomes a plain, stripped `.log`, and the `.gz` is
  removed only once the rename succeeds. A `.log.gz` that has a `.log` next to it is skipped,
  because a resumed run wrote the newer `.log`.
- **Dry run.** `--dry-run` prints the sizes before and after, and writes nothing.

It frees disk space, but it doesn't refund anything: an image already sent to a model was
billed as tokens.

## Interrogating a leaf

Every leaf's Claude Code session id is saved in its result JSON. `ask` resumes that session
with a follow-up question. The leaf still holds its context, so drilling down costs one turn
instead of a re-run:

```bash
swarm ask <resultsDir> census-edges "show the exact preload line you cited"
```

It runs through the same engine as `run`, with the same `run.log`, heartbeat and live-engine
guard, so it shows on `status` and the dashboard as that leaf running again. It uses the
leaf's own model, cwd and tool allowlist. `--model <m>` asks on a different model, through
the same governance check. A leaf whose worktree has since been removed can't be resumed. A
failed ask is recorded in `asks[]` and never downgrades the leaf's accepted result.

## Self-healing runs

Short-lived failures recover within the run. Failures that last longer stop quickly and
name how to recover.

**Rate limits** retry with exponential backoff: `retry.rateLimited`, 2 attempts by default,
with `retry.backoffMs` of 30s, each wait three times the last up to 15 minutes. The leaf keeps its slot while it waits.

**Other failures and timing.**

- An error starting a leaf gets one quick retry.
- Timeouts never retry automatically. Narrow the scope and resume instead.
- A leaf settles within 2 s of its process exiting, and within a few seconds of its timeout
  firing, even if a process it started still holds its output open.

**`fallbackModel`** (set per task) is the only substitution the engine ever makes. It is
checked against `allowedRoots` like any other dispatch target. A quota failure switches to
it immediately; a rate limit switches to it once the retries run out. The switch is logged
(`↯ fallback → glm-5.2:cloud`).

**Quota (`⏳`) is different from a rate limit.** It lasts hours, so instead of retrying, the
run reads the reset time.

- The first leaf to hit its provider's limit marks every leaf still waiting in that same
  scope as `quota`, ahead of time, unless the leaf has a fallback. This works for any
  provider (Claude, Ollama, Codex, Cursor). On Claude, it applies only to the model family the
  transcript names.
- A provider's limit message counts only on that provider's own leaves, so a leaf that
  quotes another provider's message cannot mark the others.
- Running again after the reset skips `ok` work.

**Quota preflight.** When a run has Claude leaves, the engine checks Claude's usage
endpoint first. The check is free, uses your local credentials, and is cached for
`quotaCacheSecs`.

| Reading | What happens |
|---|---|
| Exhausted, with leaves that have no fallback | the run stops before dispatch |
| At or above `quotaWarnPct` (80) | warns and carries on |
| Stale (see below) | warns and carries on |
| Any endpoint failure | carries on |

A **stale** reading is the last good one, kept past its cache time because a refresh failed
or the endpoint asked swarm to wait (`Retry-After`). When that wait is in force, the warning
gives the time it ends and says there is nothing to fix. A stale reading is the last number
anyone saw, not evidence that the account is out. The Codex and Antigravity preflights treat
stale exhausted readings the same way. `"quotaPreflight": false` skips every provider's
usage preflight, Codex and Antigravity included.

**Low memory pauses leaves; it doesn't fail them.**

- Below `minFreeMemMb` (2048), a waiting leaf stays waiting (`retrying`, with no limit).
- Below `valveFreeMemMb` (1024), with more than one leaf running, the engine stops its own
  newest leaf. That counts as `memory`, not as a failure.
- Both start again once memory frees up. They don't run on a timer, so a run that is
  entirely paused still exits cleanly if memory never recovers.
- An engine with nothing else running still starts one leaf, so the run slows to one leaf at
  a time rather than stalling.

### Usage and quota readings

`swarm quota` reports Claude's usage, the stored Ollama cloud reading, and a stored Codex
row when Codex is enabled. It does not start Codex to refresh that row. Use `swarm usage`
(`[--provider X]`) for live readings from every enabled provider:

```
claude session: 42% — resets Sun 6 Sep, 19:00
claude weekly_all: 71% — resets Sat 12 Sep, 01:00
ollama session: 12% — resets Sun 6 Sep, 13:00
ollama weekly: 87% — resets Tue 8 Sep, 01:00
codex session: 24% — resets Sun 6 Sep, 19:00
codex weekly: 58% — resets Fri 11 Sep, 09:00
```

`quota` fetches Claude's reading live. It reads Ollama's from the stored copy, because
that reading needs a cookie a person must supply and `quota` must not stall waiting for one.
It reads Codex's from the stored copy too. `usage` asks each enabled provider for a live
reading. Exit code 1 means **Claude** specifically is exhausted, on a live reading or one
still within its cache time. A stale reading (the last good one, past its cache time because
a refresh failed or the endpoint said to wait) is marked `stale · read …`, warns, and exits
0.

**`swarm ollama-usage`** fetches the `:cloud` usage reading and manages its cookie. It
needs nothing installed and doesn't depend on your provider app's own tools. On the first
run, `swarm ollama-usage --cookie '<value>'` saves the cookie and fetches straight away;
later calls reuse it. It exits 1 at 100% of the weekly limit, and falls back to the stored
reading when the cookie is expired or missing.

**`swarm cursor-usage`** saves a grok.com Cookie header with `--cookie '<value>'` and reads
the account-wide Cursor pool. An expired or unreadable cookie needs saving again, and a
failed reading counts as unknown, not zero. Cursor's cost meter estimates each model's cost
by fitting pool usage against its token use, so models without enough measurements show as
unmeasured. The account pool is shared with your editor use.

Both usage commands, and the ultraswarm hook, read usage the same way, so a reading looks
the same everywhere. Nothing turns itself on: a provider is read only when
`providers.<name>.enabled` is `true`. A provider that can't take work right now gets one
line next to the standing-mode block; a healthy provider says nothing.
