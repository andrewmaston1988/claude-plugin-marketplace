# Manifest field reference — schemas, child manifests, named runs, integrate.from

Deep reference for the manifest features below. Read when you are actually writing one of
these fields; the decision of *whether* to use them lives in SKILL.md.

### Where a leaf runs — the write tools decide

**A leaf that can write gets its own tree; a leaf that cannot reads the live repo** (under WSL mode, a repo the service cloned into the distro is read through a snapshot cut at its head that carries the requester's tracked edits and deletions; a new untracked file is absent, so commit it before dispatch; a repo on the distro's own disk is read as it stands). For
Claude, Ollama and Codex, `allowedTools` determines this. Cursor and Antigravity always count as writers.

Defaults vary by runner: Claude and Ollama get `Read,Grep,Glob,Skill` plus the machine's MCP servers, minus `mcp.off` unless the repo's `projects[].mcp.on` or the task's own `allowedTools` turns one back on; Codex and Antigravity get `Read,Grep,Glob`. An explicit `allowedTools` list replaces that default. It is only an allow-list: under `bypassPermissions`, unlisted tools can still run. A deny rule is the other half, and it is path-aware — `Tool(specifier)` form, so `Edit(//secrets/**)` holds in every permission mode — but no path rule can see `Bash`, which reaches any file through a shell command. Swarm passes no deny rules itself, so only a matching `projects[].hooks.preToolUse` guard denies the `Bash` route mechanically.

| The leaf holds | It runs in | Its branch |
|---|---|---|
| `Read,Grep,Glob` (the default for Codex) | the live repo, at the `cwd` it was given (under WSL mode, see the note above) | none — it commits nothing |
| `Edit`, `Write` or `Bash` | a private worktree cut from the run's dispatch commit | `swarm/<run>/<id>`, scoped to this run |

So granting `Bash` to a leaf moves it out of the live repo into a tree of its own. That is
intended, and worth knowing when you add the tool.

A writer sits at the same depth in its tree as in the live checkout, so cwd-relative paths in
its prompt still resolve. A gitignored cwd (`build/`, `.claude/worktrees/x`) is created in the
tree, since the checkout never carried it.

Two optional keys, both writer-only, both omitted by the common case:

- **`workspace`** — the name of a tree SHARED with other leaves. Reach for it when leaves must
  accumulate on one branch (a phased chain). Every leaf naming one workspace must be totally
  ordered by `after`: two unordered members would race in one directory, and validation
  refuses them.
- **`branch`** — a stable branch name instead of the derived one. Naming it opts out of run
  scoping by construction, so a second run of the same manifest meets the first's kept tree.
  That is the point of naming it; `prepareIsolation` still refuses to reset a tree holding
  unlanded commits.

A writer whose `cwd` is not inside a git repository is refused — there is no repo to branch
from. A reader has no such constraint: it reads wherever it was pointed, which is how a leaf
reads logs or a data dump outside any repo, and a Codex reader is launched with
`--skip-git-repo-check` for the same reason (`codex exec` otherwise refuses to start outside a
repo or a directory it trusts). `compute`, `integrate` and `manifest` nodes spawn no leaf, so
none of this applies, and naming either key on one is refused.

```json
{
  "tasks": [
    { "id": "survey", "provider": "claude", "model": "claude-haiku-4-5-20251001", "prompt": "…" },
    { "id": "implementation", "provider": "claude", "model": "claude-sonnet-5", "allowedTools": "Read,Edit,Bash", "prompt": "…" },
    { "id": "implementation-followup", "provider": "claude", "model": "claude-sonnet-5", "after": ["implementation"], "allowedTools": "Read,Edit,Bash",
      "workspace": "feat", "prompt": "…" },
    { "id": "read-logs", "provider": "claude", "model": "claude-haiku-4-5-20251001", "cwd": "C:/logs", "prompt": "…" }
  ]
}
```

`survey` reads the live repo (under WSL mode, see the note above); `implementation` gets a private tree without asking;
`implementation-followup` shares the `feat` tree with anything else naming it; `read-logs` reads a directory that is not a repo.

**To start a tree from another task's commits, use an `integrate` node** — it creates the
target tree and merges the named branches into it. There is no key for basing one tree on
another's branch. Every tree, seed ones included, is cut from the commit the run pinned when
it started, not the repo's HEAD at the moment the leaf launches; the node's `into` branch is
run-scoped like a writer's.

### Verifier role — `role`

`"role": "verifier"` marks a leaf whose job is to report on another leaf's work. `swarm run`
refuses a verifier that holds `Edit`, `Write` or `NotebookEdit`, or names a `workspace` a task
with write tools also occupies. The one tree it may name is its own, seeded by an agentless
`integrate` node — the verifier must be ordered after that node. A verifier holding `Bash` can
inspect commits, but it runs in that private tree; a read-only one gets no tree at all and reads
the live repo it was pointed at (under WSL mode, see *Where a leaf runs*). The shape is spelled out in *How a verifier link works* in
`swarm:executing-swarms`. On a Claude or Ollama verifier the engine also passes `--tools` — its
`allowedTools` as bare names, plus `ToolSearch` (and `StructuredOutput` with `returns`) — and
`--disable-slash-commands` unless `Skill` is listed, so it loads only the tools it uses; a writer
keeps the full built-in set. Every Claude and Ollama leaf runs with `outputStyle: "default"`, and
the config's `plugins.off` (minus its repo's `projects[].plugins.on`) is off in it. The only accepted role value is the string `"verifier"`; any other
value is refused. A task without `role` whose id starts with `verify-`, `review-` or `judge-`
warns when it holds edit tools or names a workspace also named by a writer. Add the role and
remove edit tools, or rename the task if it is meant to write.

### Provider identity

`provider` is **required** on every leaf — Claude ones too — and nothing is inferred:
not from the model name, not from the discovery cache, and there is no Ollama fallback.
A leaf without it fails `run` with the fix and an example. `provider` is one of
`claude`, `ollama`, `codex`, `cursor`, `antigravity` (or a registered provider). Compute, integrate and manifest
nodes spawn no leaf and take none.

```json
{ "id": "a", "provider": "claude", "model": "claude-opus-5", "prompt": "…" }
```

Claude aliases (`haiku`, `sonnet`, `opus`, `fable`) are refused as model names under any
provider — name the full id (`claude-opus-5`). Grades are filed under the model you author,
so an alias would split one model into two score rows.

`fallbackModel` needs its own `fallbackProvider` (a Claude primary cannot force a Codex
fallback, and vice versa); `fallbackProvider` without `fallbackModel` is refused. The digest
block requires `provider` too. The resolved primary/fallback/digest identities are retained
in the run's effective manifest snapshot; `runner` is derived internally and is not
manifest grammar.

`seatReason` is the escape for a seat the graded record refuses. `swarm run` fails a
task whose model has an overall record of `n` ≥ 40 that a launchable, over-canon model beats
on both quality and cost, unless the task says why the seat is used anyway: `"seatReason":
"cross-family verifier: every non-deepseek ollama model is dominated"`. It covers the task's
own seat and its `fallbackModel`, and `digest.seatReason` does the same for the digest block.
A number, an empty string or a null is refused by name. Compute, integrate and manifest nodes
take none. A refusal is per task, so a model seated by two tasks needs the reason on both.

Provider-specific roots and enabled state are checked during validation and again at
dispatch. Codex tasks accept `settings` with only an `env` key: per-leaf env vars reach
the Codex process, and any other settings key is refused by name. Codex writer leaves
get the same leaf write guard as Claude writers: `apply_patch` is confined to their own
worktree plus `outputDir` after the operator trusts swarm hooks in an interactive Codex
session; shell writes stay unguarded on both hosts.

Cursor leaves always write and require a scheduler worktree. Cursor rejects `settings` (no
per-leaf settings flag), `effort` (choose the effort in the model id), and `contextWindow`
(no control). It also rejects `writeRoots` that do not designate the whole tree or output
directory, because it cannot confine writes more tightly. An `mcp.off` server is refused
when it overlaps a server in `~/.cursor/mcp.json` or the repo's `.cursor/mcp.json`, because
Cursor cannot switch it off.

Antigravity leaves always write (`--sandbox --disable-slash-commands`) and require a scheduler
worktree (a read-only primary with an Antigravity fallback is refused at normalize; writer
primaries strip their carried `effort` on runtime fallback). Antigravity accepts `settings.env`
and rejects other `settings` keys, `effort` (choose effort in the Gemini 4 model id, e.g.
`gemini-4-neon-high`), `contextWindow` (Gemini 4 is already 1M), and typed `writeRoots` tighter
than the worktree or `outputDir`. An `mcp.off` server is refused when it overlaps
`~/.gemini/config/mcp_config.json` or `<repo>/.agents/mcp_config.json`. `returns` binds natively
via `--json-schema <path>` (including strict nullable schemas), and `mustRead` verifies completed
`read_file` calls bounded by 800 lines and 46,080 UTF-8 bytes.


### Effort — `effort`

`effort` is optional for other runners; Cursor and Antigravity reject it and use the model id instead. Every other dispatching leaf receives an explicit effort: the manifest
value wins, otherwise the model's provider-declared default is used, otherwise swarm
uses `"medium"`. When the provider declares an effort list, swarm rejects a value that
is not in that list; undeclared models accept any non-empty effort.

- **low** — quick mechanical work (existence checks, file listing, symbol locations)
- **medium** — balanced reasoning; the fallback when the leaf's job gives no strong signal either way (not a blanket default)
- **high** — cross-file invariants, multi-step traces, structured findings that must be right
- **xhigh** — hard cases between high and max; rare
- **max** — depth-bound reasoning; the hardest jobs, at the highest cost

The public provider registry supplies discovery, usage, and runner capabilities.

### Context window — `contextWindow`

`contextWindow` is an opt-in per-leaf field for `:cloud` models whose real window is 1M:

```json
{ "id": "sweep", "provider": "ollama", "model": "glm-5.3:cloud",
  "contextWindow": "1m", "prompt": "…" }
```

The only accepted value is `"1m"`. It asks Claude Code to take its 1M path by suffixing the
CLI model name; swarm keeps the model identity itself bare, so score history, denylist
matching and provider API calls still see `glm-5.3:cloud`, not `glm-5.3:cloud[1m]`.

Known windows today: `glm-5.3:cloud`, `deepseek-v4.1-flash:cloud` and
`glm-5.3-flash:cloud` have 1M windows; `minimax-m3:cloud` has 512k. Do not put
`"contextWindow": "1m"` on a model whose real limit is lower: the leaf may avoid early
compaction only to hit provider API errors past the true window.

There is no partial-window manifest value for `:cloud` leaves. A 512k model such as
`minimax-m3:cloud` cannot declare 512k through swarm today, and `CLAUDE_CODE_MAX_CONTEXT_TOKENS`
does not reach `:cloud` models. The 1M route is also measured at about +45% `:cloud` meter
cost for the same output, so treat it as supported rather than recommended.

Claude-model leaves use the existing `disable1mContext` / `CLAUDE_CODE_DISABLE_1M_CONTEXT`
path instead of this field. Codex tasks reject `contextWindow`, and Ollama `launch` mode
rejects it because the launcher validates the suffixed model name before Claude Code can
interpret `[1m]`.

### What the engine already says in every prompt

The engine appends its own notice block to every leaf's prompt, after your text: that only a leaf's **FINAL** message is recorded as its result (findings left mid-transcript are lost), and, on a codex leaf, that it has a shell rather than `Read`/`Grep`/`Glob` and which sandbox it runs in. Don't restate either — the notice is already there, and a prompt that repeats it spends tokens telling the leaf what it was just told.

### Prompt length on Windows

A leaf's `prompt` is measured through the CreateProcess-quoted command line at `swarm run` time, the engine's own notice included; a prompt over ~32k characters on Windows fails validation — point the leaf at a file holding its instructions instead of inlining it.

### Schema-guaranteed leaf output — `returns`

A task with `returns` has the schema **bound at dispatch**: a claude leaf gets it inline as `--json-schema`, a codex leaf gets `--output-schema` pointed at the strict-form copy the scheduler writes beside that leaf's result. The runner hands the model the shape from its first turn, and the result the engine reads is the parsed object the provider validated — not prose that happened to parse. Output is still validated against the JSON-Schema subset on completion, and invalid output triggers up to THREE corrective re-asks through the leaf's own resumed session (the errors are field-precise teaching lines; the first re-ask carries a citation or coverage correction too when one fired, the later ones the schema alone) — the re-ask is the backstop for a leaf that ignored its binding, not the only path; still-invalid output fails the task with those errors. A failed leaf keeps its own output as `rawOutput` on the result, so re-running the manifest resumes it on that correction — the re-asks go out against the work it already did instead of redoing it. The recovered result still records the original `prompt`; its `output`, tokens and cost are the correction's. A changed task definition, a session that cannot be resumed, or a result written before `rawOutput` existed falls back to the full prompt. Put it on any leaf whose JSON feeds `forEach.from`, `compute`, `when`, or a chain link — guaranteed shape is what makes the deterministic-steps grammar reliable on model output.

```json
{ "id": "find-sites", "provider": "ollama", "model": "glm-5.2:cloud",
  "prompt": "…return ONLY JSON: {\"sites\":[{\"file\":\"…\",\"line\":1,\"status\":\"dirty\"}]}",
  "returns": {
    "type": "object",
    "required": ["sites"],
    "properties": {
      "sites": { "type": "array", "items": {
        "type": "object", "required": ["file", "line"],
        "properties": {
          "file": { "type": "string" },
          "line": { "type": "integer" },
          "status": { "enum": ["clean", "dirty"] } } } }
    }
  } }
```

Supported keywords: `type` (`string|number|integer|boolean|array|object|null`), `properties`, `required`, `items` (one schema for every element), `enum` — nothing else (no `$ref`, no `additionalProperties`; extra fields pass). Write `required` to mean it: codex accepts only strict-form schemas, so the engine closes every object and makes each unrequired property nullable on its way out — a property you leave out of `required` can come back as `null`, and a `null` is dropped before validation rather than counted as a value (unless the property's own schema admits `null`). An object that `required`s a key it never describes under `properties` has no strict form: codex then runs without the bind, and the re-ask is its backstop. Rules: `compute` tasks never take `returns` — their output is engine-deterministic, schema the producing leaf instead; on a `forEach` task the schema validates each clone and the parent's aggregate array is exempt. `run` lists schema'd tasks in the approval preview.

**Citations are verified mechanically — warn, never destroy.** When a `returns` schema declares citation-shaped objects — `properties` with `file` (string), `line` (integer), `quote` (string), all three `required` — the engine string-matches every citation against the actual file after schema validation: the quote (whitespace-normalised; first line of a multi-line quote) must appear on the cited line or within ±2 (near-misses pass, recording drift). A refuted citation gets ONE corrective re-ask — shared with the first of `returns`' re-asks when the schema missed too, and never a turn of its own beyond that; a still-refuted one **never fails the leaf and never deletes the finding** — it is annotated in place (`citation: "verified" | "drift" | "refuted"`), the leaf stays `ok` with its output intact, and the closing block plus `citations: {checked, drifted, refuted}` say so loudly. The mechanical check cannot tell a fabrication from a whitespace-mangled quote of a real line (decompiled/minified code defeats it), so it flags; the **verifier wave** — an LLM that reads the file — is what rules. Put this shape on every finder that cites code, and route its output through a verifier. Paths resolve against the leaf's cwd (out-of-cwd citations are refuted); `"verifyCitations": false` on the task opts out. `run` announces covered tasks.

**Finder-prompt guidance: quote a SHORT distinctive fragment (10–40 chars), not the whole line.** The check matches a substring of the cited line, so a fragment of a 200-char decompiled line verifies where a reformatted full-line quote would refute. Tell finders to cite the smallest span that identifies the code, and to omit any finding whose quote they cannot vouch for — the gate is the backstop, the finder prompt is the front line.

### A command that checks the output — `check`

`check` is an **argv array**, never a shell line: `["node", "/abs/check-report.mjs", "{output}"]`. The engine writes the text under check to `<resultsDir>/results/<id>.check.txt`, replaces `{output}` in any element with that path (so a path with spaces stays one argument), and runs the command in the task's cwd with no shell. Under WSL mode an element that is a whole Windows path is rewritten as a `mustRead` path is; a Windows path inside an element is left as written, and `run` warns. **Exit 0** passes. **Exit 1** rejects, and the checker's stdout plus stderr — capped like any inline output — become the correction: the leaf is resumed in its own session up to THREE times, and each re-ask is judged afresh. Any other exit, a command that cannot start (missing executable), or the fixed 120 s deadline means the checker is broken, and the leaf fails at once — re-asking a model cannot repair a command, so the diagnostic is the result, with `checkFailed: true` and no re-ask. A check still rejecting after the re-asks fails the leaf the same way; either way the leaf's own answer is kept as `rawOutput`, so re-running the manifest resumes the existing work on the correction. The check budget is independent of `returns` (three) and `mustRead` (four) — a rejection spends neither, and a refuted citation keeps its one correction however many check re-asks ran. What the command reads: on a `returns` task, the validated JSON (nulls dropped, before citation annotation) and only after the shape holds — invalid output never reaches it; on a prose task, the leaf's raw output. Put it on a reviewer whose report has a structural contract (a required section, a length floor, a parseable table) that no schema can express. Rules: `check` alone enters the contract — no `returns` or `mustRead` needed; leaf-only (never `compute`/`integrate`/`manifest` nodes); on a `forEach` task every clone is checked on its own output, while the parent's aggregated array is exempt (as with `returns`), so a command that can only read a single answer runs once per clone; it runs before the engine's commit gate, so a checker must not assume the leaf's edits are committed, and anything it writes must go OUTSIDE the leaf's worktree or to an ignored path — a file the checker leaves in a writer's tree reads as uncommitted work and earns a commit re-ask; a changed `check` re-runs the task, and a result written before it existed is never reused for a checked task. `run` announces checked tasks.

```json
{ "id": "review-gate", "provider": "claude", "model": "claude-opus-5",
  "prompt": "Review the diff. Your FINAL message is the report.",
  "allowedTools": "Read,Grep,Glob",
  "check": ["node", "/repo/scripts/check-report.mjs", "--report", "{output}"] }
```

### Proven read coverage — `mustRead`

A leaf with `mustRead` must prove, from its OWN transcript, that it read the files/ranges it declares. A codex leaf gets capped read-plan part files up front and should run each listed command in its own call before answering. After the run the engine parses the leaf's transcript — a claude leaf's `Read` tool calls, an antigravity leaf's `read_file` tool calls, or a codex leaf's exit-0 shell commands — and checks each required range against them. A shortfall gets re-asked while each turn closes lines, up to four coverage re-asks; the first is always granted, and every coverage re-ask carries the teaching block. The re-ask names each uncovered range with a ready-to-paste call in the leaf's own reader: `Read offset <a> limit <n>` for a claude leaf, `read_file` with `Path`/`StartLine`/`EndLine` for an antigravity leaf, `sed -n '<a>,<b>p' <path>` for a codex leaf, or on Windows `@(Get-Content -LiteralPath '<path>')[<a-1>..<b-1>]`. A leaf that engages with none of its inputs fails with `coverageFailed`; partial reads stay ok, and an unparseable transcript remains a warning. For codex, a single required line over the output cap is `uncoverable`, not a missed range; items with no coverable lines are excluded from `required`. The result carries `coverage: { status, required, read, missedItems, missed, uncoverable }`; `missedItems` counts items not fully covered plus resolve misses, while `missed` lists uncovered ranges. `run.log` records a `{event:"coverage"}` line, `mechanicalOf` a `coverage` column, and the closing block prints both counts. Put it on a reviewer or verifier that MUST have seen the principle doc / diff shard before it opines.

```json
{
  "tasks": [
    {
      "id": "review-architecture",
      "prompt": "Review the scheduler for architectural defects.",
      "provider": "claude", "model": "claude-opus-5",
      "allowedTools": "Read,Grep,Glob",
      "mustRead": [
        "plugins/swarm/src/scheduler.mjs",
        { "path": "plugins/swarm/src/coverage.mjs", "lines": [[1, 120], [200, 260]] }
      ]
    }
  ]
}
```

Entry forms: a bare string (whole file — the engine reads it to count lines, an empty file requires nothing); `{ "path", "lines": [[a, b], …] }` (exactly those ranges); `{ "index": "<file>", "lane": <n>? }` (a JSON `{ entries, lanes? }` doc whose entries expand to requirements — one level, no nesting). A `{{resultPath:<dep>}}` in a `path`/`index` resolves to the dep's result file (dep must be in `after`; only `resultPath`, never `{{result:}}`). Rules: leaf-only (never `compute`/`integrate`/`manifest` nodes); on a `forEach` task it copies to every clone unchanged (same lane per clone); relative paths resolve against the leaf's cwd, absolutes stand (principle files and shards live outside the worktree) — under WSL mode a Windows absolute path is rewritten to the distro clone, to the snapshot for a read-only leaf, or to `/mnt/<drive>` outside every mapped repo; Read paths compare case-insensitively on Windows; the counted reads are the reader's own: for a claude leaf the `Read` tool only (a Bash `cat`/`sed`, a Grep, an MCP read do not — they carry no checkable offset/limit and the harness truncates Bash output); for an antigravity leaf the `read_file` tool only (`StartLine`/`EndLine`, clamped to `read_file`'s 800-line and 46,080-byte per-call caps); for a codex leaf an allowlist of shell shapes — `type`/`cat` (whole file), `sed -n '<a>,<b>p'`, `head -n <n>`, `Get-Content -TotalCount <n>`, `@(Get-Content -LiteralPath '<path>')[<a-1>..<b-1>]`, joined by `;`, `&` or a newline, with a literal `$var = '<abs>'` resolving a later `(Join-Path $var '<name>')` in the same command — where a piped, redirected or failed-exit command counts nothing, exactly as a Grep is not a Read. Codex shows the model only the first and last ~20,000 bytes of a command's output, so a dump past ~40,000 bytes proves the lines inside those two windows and no more, and a command whose output past the cap comes from more than one statement marks its reads `unverifiable` (read one file per command). Codex leaves get capped read-plan parts up front; over-cap single lines are `uncoverable`, and their items with no coverable lines leave `required`. For an incomplete leaf, coverage re-asks continue while each turn closes lines, up to four turns, and a leaf that engaged with none of its inputs fails; partial reads remain ok. Any other runner fails closed — the whole requirement is recorded missed. Cap: 500 entries (use an index above that). Size: `run` refuses a seat whose reads (bytes/4, plus the prompt) exceed 50% of its known window — the roster `contextLength`, or 200k for a `:cloud` seat without `"contextWindow": "1m"`. When a seat's window is unknown and mustRead is estimated at 100k tokens or more, `run` warns without refusing. `run` announces enforced tasks. The rule bites at authoring too: a task whose prompt hands the leaf `{{resultPath:<dep>}}` without naming that token in `mustRead` is refused — nothing else would prove the leaf opened the file it was handed, a task on a runner whose transcript cannot be parsed is exempt because the proof does not exist there, and any `{ "index" }` entry satisfies the rule for every token, since the index's own entries are substituted only at check time.

### Host — `host`

A top-level key, `"windows"` or `"wsl"`. Absent, the config decides: WSL mode on sends the run to the distro's service, off runs it on Windows. A child manifest may not set it — the parent owns the run.

`"windows"` runs the engine on Windows even with WSL mode on. Use it when any leaf needs Windows-only tools: MSBuild, PowerShell 5.1, a Windows-only MCP server. A distro session refuses it with `dispatch this manifest from a Windows session`. `"wsl"` on a machine with no `wsl.distro` is refused, naming the fix. A resume whose `host` contradicts where the run started is refused. `run` prints `host: <value> (manifest)` when the key is set. docs/platforms.md, "WSL service mode", covers the service.

### A page for the run's answers — `template`

`"template": { "use": "review-board-3f9a1c", "reads": ["find-bugs", "check-bugs"] }`, at the top level, shows an HTML page you wrote beside the run's agents on the dashboard. `use` is the name `swarm template --author <file.html>` printed; `reads` lists the task ids whose answers the page gets. `run` refuses a name that is not saved and an id that is not in the manifest. It changes no task, so adding or changing it never re-runs a finished leaf. How to write the page: [templates.md](templates.md), or `swarm template`.

### Child manifests — a reusable sub-pipeline as one node

A task with `"manifest": "<path>"` runs that child manifest as one node — the child's tasks join the run under `<node>~<childId>` ids, and the node's output is a JSON object of the child's terminal tasks (`{"<taskId>": <output>, …}`). Combine with `forEach` for the core case: a tuned multi-stage pipeline executed once per item. One nesting level; the child's worst-case leaves multiply into `run`'s preview and estimate.

```json
{ "tasks": [
    { "id": "repos", "provider": "ollama", "model": "glm-5.2:cloud", "prompt": "…return ONLY JSON: [\"repoA\", \"repoB\"]" },
    { "id": "audit", "manifest": "audit-one-repo.json", "after": ["repos"],
      "forEach": { "from": "repos", "path": "", "maxItems": 6 } }
  ] }
```

`audit-one-repo.json` is a normal manifest (its prompts may use `{{item}}`/`{{index}}` when the node has `forEach`), except: no `resultsDir`/`concurrency`/`digest`/`cwd`/`host`/`template` (the parent owns the run), and no `manifest` tasks of its own (one level). The node itself is an agentless container — `model`/`prompt`/`returns`/etc. belong on the child's tasks; only `after`, `when`, `forEach`, `timeoutMs` go on the node.

### Folding a `forEach` fan-out back — `integrate.from` naming the parent

`integrate.from` accepts a `forEach` task's id, meaning **every clone that expanded from
it**: `from: ["fix"]` resolves at merge time to `fix[0]`…`fix[n-1]`, in index order — exactly
as if the author had listed the clones by hand, which is impossible at authoring time since
clone ids are minted at run time from the source array's length. `integrate()` itself is
unchanged: it still merges named branches sequentially into the `into` worktree, a content
conflict still stops the merge with markers left in the tree, the node `ok`, the conflicted branch
and its paths in `conflict` (`conflicts` is the older alias carrying the same paths), and the clones
still to merge in `pending`. A capped or empty
`forEach` source leaves nothing to merge; a failed clone is handled exactly as a failed
hand-listed source is today. `run`'s preview line reuses the `forEach`'s own cap:
`join ≤ 30 branches (fix forEach)`. See docs/manifests.md, "Merging a `forEach` fan-out back", for the
worked example.

### Named manifests + args — recurring runs, saved once

A recurring shape (standing audit, per-repo sweep, judge panel) is saved once and re-run by name with fresh parameters — never re-authored:

- **Save by Write** — no save subcommand. Repo-shaped runs: `<cwd>/.swarm/manifests/<name>.json`; cross-repo shapes: `~/.swarm/manifests/<name>.json`. `swarm list` shows what is saved where.
- **Invoke by name**: `swarm run <name> --args '{"base":"master"}'` — a ref without a path separator or `.json` suffix is a name. A name in both scopes fails loudly (disambiguate with a path); `run` prints which file a name resolved to.
- **`{{args.<key>}}`** in any prompt (parent, child, digest instructions) substitutes from `--args` at load, before validation — same vocabulary as `{{item}}`/`{{result:}}`. An unreferenced supplied key and an unsupplied placeholder both fail validation; nothing ever substitutes to empty. A child manifest referenced by a saved parent resolves relative to the parent's own directory.
- Each distinct `--args` value gets its own default results dir (fingerprinted stem), so resume never crosses parameterizations.
- Gate a named run on `run --resolved` — see the offer gate in `SKILL.md`.
