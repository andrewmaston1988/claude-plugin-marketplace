// The CLI usage text: every subcommand, its arguments, and one line on what it does.
export const USAGE = `usage: swarm.mjs <command>
  models [--all]             list launchable models from enabled providers (+ Claude aliases)
  list                       saved manifests (<cwd>/.swarm/manifests + ~/.swarm/manifests)
  validate <manifest.json | name> [--args '<json>'] [--resolved]   lint; exit 1 with readable errors
  run <manifest.json | name> [--args '<json>'] [--force | --redo <id,...>]   execute the plan (use Bash run_in_background)
  status <resultsDir>        one-shot progress view of a run (reads run.log)
  status <resultsDir> --watch [--interval <secs>]   live repaint until Ctrl-C
  status --mine              this session's finished runs still holding kept worktrees, each with its prune command
  wait <resultsDir> [--timeout <secs>]  block until the run settles, then print the final roster (exit 0 clean · 1 leaf not ok · 2 engine died · 3 timed out)
  stop <resultsDir>          cooperative stop: signal a live engine and wait, or record a dead one — never kills a process
  prune <resultsDir> [--dry-run] [--discard-unlanded]   deletes at once — --dry-run previews; refuses a live run, keeps unlanded or dirty work and names it
  migrate-home [--distro] [--requester-home <winHome>]   move runs/ → output/ and worktrees/ → .worktrees/ under a lease; local-only when the config has no wsl block
  compact <path> [--dry-run]  strip inline image bytes from every leaf transcript under a results dir, run dir or runs root — --dry-run measures only, a live run is skipped
  mcp list [--json]          MCP servers a leaf starts, with today's off/on state and the repos that turn one on
  mcp set --off <a,b> [--repo <repo>=<servers>]…   write the leaf MCP config: the off list plus the repos that turn one back on
  plugins list [--json]      installed plugins, with today's off/on state and the repos that turn one on
  plugins set --off <a@m,b@m> [--repo <repo>=<plugins>]…   write the leaf plugin config: the off list plus the repos that turn one back on
  report <resultsDir>        render the run's digest.md/report.md → digest.html/report.html (self-contained, theme-aware; backfill for old runs)
  ask <resultsDir> <taskId> "<question>" [--model <m>]   resume a finished leaf's session with a follow-up
  quota | usage              provider utilization per limit window (exit 1 when Claude is exhausted)
  ollama-usage [--cookie '<value>']   ollama.com :cloud weekly-allowance meter (exit 1 when exhausted)
  cursor-usage [--cookie '<value>']   save a Cursor Cookie header and read its account pool
  usage --provider cursor    Cursor account pool: % of the billing cycle, shared with the editor (account-wide); reads its cookie file, and an unreadable one prints unknown with a re-save line, never 0%
  usage --provider antigravity   Antigravity Gemini 5h/weekly quota via \`agy usage --json\` (cached; stale/unknown on error)
  grade --init <resultsDir>  write grades.json — one skeleton row per model leaf (Claude tiers included), for you to fill in
  grade --file <grades.json> [--new-domain <name>]   validate the filled batch and append it to ~/.swarm/model-scores.jsonl (a domain outside the eleven is refused once unless --new-domain confirms it for this batch; repeat the flag per domain)
  grade --waive <resultsDir> --reason "<text>"   excuse a run from grading — writes grade-waiver.json, never a store row
  perf [--aspects | --aspect X] [--model Y] [--domain D] [--task T] [--overall] [--all]   ranked table by default; --aspects = every aspect table; --overall = default (alias); --all = show superseded rows
  scores backfill-realmodel [--dry-run] [--allow-drops]   rewrite alias-named score rows to the model their leaf transcript reports
  cost                       one cost list per provider, cheapest to dearest (meter + static rate cards)
  refresh-prices [--dry-run]   re-read both vendors' published price tables and bank them at ~/.swarm/rate-cards.json
  serve [--daemon]           phone dashboard over ~/.swarm/output/ on the LAN, reading legacy ~/.swarm/runs/ during cutover (config: dashboard.enabled/port/bind/token)
  serve restart | doctor | stop | status | enable | disable | install-autostart | uninstall-autostart
  service install | start | stop | restart | status | doctor   the WSL service in the distro (doctor exits 1 when any check fails)
  config init                write every shipped key into ~/.swarm/config.json, keeping what is set and folding an old-shaped file ("provider"/"codex") into "providers" — it prints the mapping and leaves the previous file at config.json.bak; the /swarm:swarm setup skill walks it
  statusline install         write the self-resolving statusline shim to ~/.swarm/statusline.mjs and print the settings.json line
  install                    put swarm on PATH: bash + cmd wrappers and the resolver copy in ~/.local/bin (idempotent; never edits a shell profile)`;
