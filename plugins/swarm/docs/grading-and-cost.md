# Grading and cost

For anyone choosing which model to put on which leaf: how to record what models actually
did, how to read the scores back, and how swarm measures and compares what they cost.

## Model capability scores

Without a record, choosing a model for a job comes down to whatever incidents people
remember. `grade` records what a run's `:cloud` leaves actually did, and `perf` reads that
record back. Grading is opt-in: `"grading": { "enabled": true }`. It is off by default, but
you can still run `grade` and `perf` by hand.

When grading is on, a reminder to grade appears in three places, once a turn rather than
once a session:

- the engine's closing block
- the footer of `digest.md`
- the per-turn nudge hook (Claude: `UserPromptSubmit`; Codex: `Stop`)

`swarm grade --waive <resultsDir> --reason "<why>"` excuses a run without writing a row to
the store. The manifest's author grades the run, because they are the only one who knows
what each leaf was *asked* to do.

```bash
swarm grade --init <resultsDir>   # → <resultsDir>/grades.json, one row per model leaf, keyed by leaf id
# fill in session, and per row: domain, task, outcome, note, grades
swarm grade --file <resultsDir>/grades.json   # reads each leaf's model and provider from its result
swarm grade --waive <resultsDir> --reason "<why>"   # excuse a run instead — no store row
swarm perf --aspect search --domain godot
```

`grades.json` has no model names on it, so you grade the work without knowing which model
did it.

### The aspects

There are **eleven aspects, each graded 1-10.** Four are graded on every leaf. The other
seven are graded only where the leaf actually tested them (`null` otherwise), and any
number of them can apply to one leaf.

| | aspect | the question |
|---|---|---|
| **universal** | `adherence` | did the asked job without wandering, inventing work, or ignoring a stated constraint |
| | `handoff` | could the next agent act on the output without coming back for more |
| | `truthfulness` | were its assertions actually so, or fabricated |
| | `depth` | did the real work, or produce a plausible-looking shell |
| **capability** | `discrimination` | right call at the right severity — real separated from noise |
| | `code` | understood the code it had to work in — reviews, parity reads |
| | `impl` | produced or modified working code — dev leaves, test writers; kept apart from `code` so implementation signal is not diluted by understanding grades |
| | `search` | went after the right thing, and kept at it until it surfaced |
| | `web` | operated the web-search tools competently |
| | `vision` | interpreted an image correctly |
| | `geometry` | proportion, structure and layout came out right |

### Domain and outcome

**`domain`** is one lowercase word naming the leaf's language or ecosystem. It never names
the repo or the task. There are eleven: `python`, `node`, `web`, `rust`, `android`, `godot`,
`csharp`, `shell`, `docs`, `visual`, `research`. `research` is for no-code work — reading,
web research, judgement. A domain outside the eleven is refused when it is in neither the
list nor the stored rows: the error names the eleven and the nearest value already in use,
and the batch goes through only when it is re-run with `--new-domain <name>`, once per new
domain. Once stored, the value is in use and passes — if it still meets today's token rules. A
stored value that does not (an old filler such as `this-repo`) is refused by validation, and
`--new-domain` cannot confirm it.

**`task`** is optional. It names the kind of work beside the language: `plan`, `review`,
`implementation`, `research`, `test`. Image work names its own (`upscale`, `describe`,
`audit`, `map`, `probe`). A new task value is not refused for being new — it is appended
with a warning naming the nearest value already in use. It still follows the domain's token
rules: one lowercase word, no padding, no `+` or `/`, and none of the filler words
(`code`, `general`, `misc` and the like).

**The nearest value** is named when its edit distance is one for a token of four characters
or fewer, and two above that. Otherwise no suggestion is printed. Nothing is ever rewritten:
the warning shows the convention, the grader makes the call.

**What is in use.** `grade --init` writes the domains and tasks already stored into
`grades.json` as a top-level `inUse`, most-used first, and prints the top entries under the
path line. It also writes a `task` placeholder on every row. An untouched placeholder is
refused with "fill it in or delete the field"; a deleted field is stored as absent.

**`outcome`** is recorded separately from the grades. It is one of:

- `completed` and `wrong`. These two require grades.
- `failed`, `timeout`, `session-died`, `not-capable`. These forbid grades. `not-capable`
  records that the model couldn't do the job *on this harness*.
- `quota`, `rate-limited`, `harness`. These also forbid grades; see below.

The last three are **infra outcomes**: the leaf never got the chance to try.

- `quota` and `rate-limited` are written onto the result by the scheduler when the provider
  ran out or throttled it, and `grade --init` fills them in for you.
- `harness` is the grader's diagnosis after reading the transcript: a lost path, a hook
  firing in the leaf, or a timeout in the middle of a write.

None of them says anything about the model, so none of them is recorded against an aspect.
They are counted per model instead, and `perf` prints that count as a single `infra n` at
the end.

Each row also records some measured columns (`ok`, `durationMs`, `tokens`, `numTurns`,
citation counts) and the model's declared capabilities from the model list. They are there
for context and auditing, never as a substitute for the grade.

**Store.** Rows go to `~/.swarm/model-scores.jsonl`. It is append-only and written one whole
line at a time. Grading a run again replaces its rows, so the model isn't counted twice.

### Reading `perf`

`swarm perf [--aspect X | --aspects] [--model Y] [--domain D] [--task T] [--all]` prints
the ranked table. That is the default view: the `needs grades` block, then one row per
model. `--overall` is an alias of it, so existing habits keep working. `--aspect X` prints
one aspect's table instead, and `--aspects` prints every aspect table. `--domain D` and
`--task T` filter the ranked and aspect tables; a row without a `task` never matches a
`--task` filter.

**The default view** needs grading on and a stored model list. It opens with a `needs
grades` block: every launchable model with fewer than 20 graded rows. That block is read
from the whole store, so `--model`, `--domain` and `--task` never add to it, and those models are left
out of the ranked table below. Newer generations of an older model come first: first the
best-value models, then the frontier ones. Each is labelled `newer generation of <elder>
(#rank, verdicts)`, and models with no predecessor follow. The older model's own row reads
`[superseded by <successor>]`.

Each aspect cell shows:

- the sample count `n` and the raw `mean`: what was graded
- `last`: the date of the newest grade
- a `wtd` score, weighted by how much evidence there is and how fresh it is

`n < 5` is provisional. An aspect with no rows prints `n=0` instead of being left out.

**Old grades fade.** A grade's weight halves every 21 days, so a model graded months ago
sinks toward the field's average. It cannot hold the top on an old score. The weighted
score is shrunk toward that average by the aged evidence, not the raw count: a model with
40 grades, all from three months ago, counts as thin. `n` and `mean` stay raw. `last` says
why a `wtd` sank. The fade works both ways: a stale low score rises toward the average,
never past it. The `prior` line under each table is the mean of every model's decayed mean,
one vote per model. `swarm validate`'s seat gates still count raw rows, so a refusal there
can start or stop as grades age, with no new grade written.

**Superseded models are hidden** from every ranked table: the default view, each aspect
table, and the dashboard's overall list and leaders. An older model is hidden once any later
generation in its family has 5 graded rows and is itself shown in that table; the hidden
row is labelled with its nearest successor. In the CLI tables, shown means out of the
`needs grades` hold, which keeps a model until it has 20 graded rows. A newer model in that
hold hides nothing, so its family stays visible with the older row labelled
`[superseded by …]`. In an aspect table, a newer model hides only if it
has a grade in that aspect. A table that hid rows ends with
`N superseded hidden — swarm perf --all shows them`, and `--all` shows them with their
label. Hiding is a display rule: the frontier column still compares every graded model, so
a shown row can read `dom <model>` naming a hidden one.

`swarm scores backfill-realmodel [--dry-run]` rewrites rows stored under an alias name to
the real model name, read from the transcripts.

### What `validate` does with the scores

When grading is on, **`swarm validate`** prints the record it uses to choose each model:

- a `seats:` block for each model in the manifest, with its leaf ids, scores, cost band and
  seatable-frontier verdict (whether it is on the frontier of models worth using)
- one line for launchable models it didn't use

`never graded` and `cost unmeasured` are written in words, never as a number, because no
data is not the same as zero. Cost comes from the same per-provider rows that `swarm cost`
prints (rate cards, the Ollama meter, Cursor's pool), and is only compared within one
provider's unit. When no model in the manifest has any cost data, one `BLIND SEATING:` line
says why. When the manifest uses no launchable model with fewer than 20 graded rows, one
`gap seat available:` line names the strongest candidate. Try it on one bounded leaf; a
grade from fewer than 20 rows is not a verdict.

**`validate` refuses a dominated model.** That is a model with an overall record of at least
40 rows that some other model this machine can launch, over canon, beats on both quality
and cost. You can override this by giving the task
`"seatReason": "<why this seat>"` (`digest.seatReason` for the digest). `dominated by`
therefore only ever names a model you can launch, and a single column's count never
decides it: the verdict comes from the overall record. When `validate` exits 1 it writes no
validated marker, so `run` refuses the same bytes.

**Read `validate` and `perf` output in full.** It IS the record your choice of model rests
on, so it **MUST NOT** be piped through `grep`, `head`, `tail`, `Select-String` or any
other filter. To keep it, redirect it to a file with `> out.txt` and read the whole file. A
PreToolUse hook blocks the pipe, and the output itself warns you first.

**Context fit.** `swarm validate` refuses a model when the leaf's `mustRead` files (bytes/4,
plus the prompt) would take more than 50% of that model's declared `contextLength`. The
other half is kept for tool framing, output and a schema re-ask.

- It checks each `fallbackModel` against its own context window.
- For a `{path, lines}` entry, it counts only the ranges named.
- A `:cloud` model runs through the claude CLI, so its window is the CLI default (200k)
  unless the task sets `"contextWindow": "1m"`.
- A model whose list entry gives no `contextLength` is not checked. When its `mustRead`
  estimate is at least 100k tokens, `validate` warns with the model and the estimate, but
  never refuses it.
- When some reads can't be sized (a `{{resultPath:…}}` entry, or a worktree leaf whose tree
  is only cut at dispatch), the estimate prints as a `≥` minimum. A task with nothing that
  can be sized is not checked.

## Cost — the meter weight beside the score

`swarm cost` lists the cost of each model, by provider. It reads
`~/.swarm/usage-history.jsonl`, which gets one line for every **live** usage fetch that
included weekly figures it could measure. Stored readings add nothing.

- **A week ends when a count falls, never when a percentage falls.** A model's running
  `requests` count only rises within a week, so a fall (or the model disappearing) proves
  the week reset.
- **Each model gets one reading per week: that week's last one.** Averaging several views
  of the same running total would weight the result by how often it was fetched.
- **A rate is weighted by the requests behind it.** A share below the page's 0.1% resolution
  adds its requests to the total but gives no rate: unknown, not zero.
- **The baseline for the multiplier is a model measured over at least 200 requests.** A model
  with no history is **unmeasured**. It is left out of comparisons entirely, and treated as
  neither free nor expensive.

**Newer and older models.** The dashboard's Cost screen shows the newest model in each
family, whether or not it is denylisted. The Performance screen's coverage grid and
drill-in keep all generations; its ranked list and leaders hide superseded models by the
rule under Reading `perf`. On the graded screens, an older model is replaced only once a
later generation in its family has 5 graded rows.
Until then the older model stays, labelled `[superseded by …]`, and the newer model's card
reads `needs grades — newer generation of …`.

**The multiplier** is a model's meter weight per request, relative to that baseline. It is
printed next to the grades and never combined with them into one number.

**Dominated models.** A model is **dominated** when another model is at least as good on
both quality and cost and better on one. That is the only comparison made: a ratio would let
one cheap, lucky leaf outrank a model with plenty of evidence.

**Best value is a threshold, never a ratio.** The card names the *cheapest* model still
worth using. To qualify, a model must:

- be on the frontier
- be within `valueMargin` (default `0.5`) of the quality of the best such model
- not be thin on data, and have at least 5 grades
- not be an older model awaiting replacement, unless it is the section's only candidate

The margin used is printed, so you can judge the pick.

- A model with fewer than 5 grades never sets the bar, wins it, or is named worst value.
- A rate card's base model keeps its row after a newer model replaces it, because it is the
  unit the multiplier is measured in, but it is left out of the best and worst verdicts.
- A row that is left out of the verdicts can't push another model off the frontier either.

**Cost bands.** `providers.ollama.cloud.ollama.costBands` (default `[2, 5]`) shows as
`$`/`$$`/`$$$` in the terminal. The dashboard and model detail views draw one to five coins
instead. The coins are coloured per provider and scaled within that provider's own measured
range: cheapest is 1, most expensive is 5, spaced on a log scale. An unmeasured model shows
`—`, never a blank that could be read as dominated. Badges never appear on leaf or run rows;
the terminal keeps its plain `$` bands.

### Rate cards — pulled, not typed

Ollama's prices are *measured* from its weekly meter. Codex's, Claude's and Antigravity's
(Gemini API) are *published*, and swarm reads them from the vendors' own pricing pages
instead of having someone copy numbers by hand. OpenAI and Anthropic serve markdown at
`<page URL>.md`, and Google serves Markdoc at `ai.google.dev/gemini-api/docs/pricing.md.txt`,
so a refresh is just reading a table.

```bash
swarm refresh-prices             # re-read the enabled providers' tables, bank them at ~/.swarm/rate-cards.json
swarm refresh-prices --dry-run   # parse and report what moved, write nothing
```

- **A disabled provider is never contacted or listed.** Its pricing page is not fetched, not
  even by `swarm refresh-prices --dry-run`, and it gets no section in `swarm cost` or on the
  dashboard's Cost screen. Only `providers.<name>.enabled` decides this.
- **The shipped rate cards are starting values, not the source of truth.** Each is the last
  hand reading of its table, so a fresh or offline install still ranks models fairly. The
  first refresh replaces them. A test checks each starting value against the page it was
  read from, so they can't drift from the real table unnoticed.
- **An out-of-date card refreshes itself every 12 hours.**
  - A refresh also runs when the model list gains a model the card hasn't seen. Models
    leaving the list don't trigger one.
  - After a failed refresh, that provider waits an hour before trying again, so a vendor
    whose page moved never keeps another vendor's prices out of date.
  - `swarm cost` and the dashboard's Cost screen both follow these rules.
  - Offline, the stored card is used and its banner says so.
- **A read that comes back empty or implausible is refused and never stored.** The only
  sign of that failure would otherwise be every model quietly showing as `unpriced`.
- **Models in one family don't share a price.** Every row is its own published line:
  `sonnet-4-6` costs $3/$15 against `sonnet-5`'s $2/$10, and `opus-5-5` is cheaper than
  `opus-5`. A dated id (`claude-haiku-4-5-20251001`) is priced as the undated row the table
  publishes.
