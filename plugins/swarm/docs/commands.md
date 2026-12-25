# Command reference

For anyone who already uses swarm and wants every `swarm` command on one page. Commands
marked `[wsl]` are sent to the WSL service when a `wsl` block is set; see
[platforms](platforms.md#what-is-forwarded-to-the-distro).

```bash
swarm service install | start | stop | restart | status | doctor  # WSL service; see platforms.md. [wsl] below = forwarded to it when `wsl` is set
swarm models [--all]       # discover launchable rows from enabled providers — run first [wsl]
swarm list                # saved manifests (<cwd>/.swarm/manifests + ~/.swarm/manifests)
swarm run <plan.json | name> [--args '<json>'] [--resolved]  # preview: lint + seats; prints confirm line; dispatches nothing. Foreground, never piped [wsl]
swarm run <plan.json | name> [--args '<json>'] --confirm <token> [--force | --redo <id,...>]  # dispatch the latest preview's token (run_in_background) [wsl]
swarm template             # how to write a page the dashboard shows a run's answers in
swarm template --author <file.html>  # check the page, save it under ~/.swarm/templates and print the name for a manifest's `template.use`
swarm status <resultsDir> [--watch [--interval <secs>]]  # progress view; --mine lists this session's kept runs
swarm status --mine       # list this session's finished runs still holding kept worktrees
swarm wait <resultsDir> [--timeout <secs>]  # wait for settlement (exit 0 clean, 1 leaf not ok, 2 engine died, 3 timed out); forwarded to the service for a WSL run [wsl]
swarm stop <resultsDir>    # cooperatively stop a live engine; reaps every process its leaves started
swarm prune <resultsDir> [--dry-run] [--discard-unlanded]  # destroy kept trees and branches [wsl]
swarm migrate-home        # move ~/.swarm/runs → output and ~/.swarm/worktrees → .worktrees under a lease; drives the WSL half when `wsl` is set, local-only when it is null
swarm compact <path> [--dry-run]  # strip inline image bytes from leaf transcripts
swarm mcp list [--json]    # list leaf MCP servers and off/on state [wsl]
swarm mcp set --off <a,b> [--repo <repo>=<servers>]…  # set leaf MCP configuration
swarm plugins list [--json]  # list installed plugins and off/on state for leaves [wsl]
swarm plugins set --off <a@m,b@m> [--repo <repo>=<plugins>]…  # set leaf plugin configuration
swarm ask <resultsDir> <leaf-id> "follow-up?" [--model <m>]   # interrogate a finished leaf [wsl]
swarm report <resultsDir>   # render the run's digest.md/report.md → digest.html/report.html (backfill for old runs)
swarm quota                # Claude plus cached cloud-provider utilization [wsl]
swarm usage [--provider X] # live usage from enabled provider capabilities [wsl]
swarm ollama-usage [--cookie '<value>']  # ollama.com session/weekly usage
swarm cursor-usage [--cookie '<value>']  # Cursor account-wide usage pool
swarm grade --init <resultsDir>   # write grades.json — one skeleton row per model leaf, with the domains and tasks in use; no model names on it
swarm grade --file <grades.json> [--new-domain <name>]  # validate the filled batch and append it to the score store; each --new-domain accepts one domain outside the eleven
swarm grade --waive <resultsDir> --reason "<text>"  # excuse a run from grading
swarm perf [--aspect X | --aspects] [--model Y] [--domain D] [--task T] [--overall] [--all]   # ranked table by default, --overall is its alias; aspect tables with --aspect/--aspects; --all shows superseded rows
swarm scores backfill-realmodel [--dry-run] [--allow-drops]  # rewrite alias-named score rows from transcripts; refuses to drop a row unless allowed
swarm cost                 # list costs per provider
swarm refresh-prices [--dry-run]  # refresh published provider price tables
swarm serve [--daemon]     # start the phone dashboard
swarm config init          # write shipped config keys, preserving existing values
swarm statusline install   # install the self-resolving statusline shim
swarm install              # install the swarm command on PATH
```

Where each command is explained:

| Commands | Page |
|---|---|
| `service` | [platforms](platforms.md#wsl-service-mode) |
| `models`, `list`, `run` | [manifests](manifests.md) |
| `status`, `wait`, `stop`, `prune`, `migrate-home`, `compact`, `ask`, `report`, `quota`, `usage`, `ollama-usage`, `cursor-usage` | [results and recovery](results-and-recovery.md) |
| `mcp`, `plugins`, `config init` | [setup and config](setup-and-config.md) |
| `grade`, `perf`, `scores`, `cost`, `refresh-prices` | [grading and cost](grading-and-cost.md) |
| `serve`, `statusline`, `template` | [dashboard and notifications](dashboard-and-notifications.md); `template` also in [the instruction book](../skills/swarm/templates.md) |
| `install` | [README](../README.md#install) |
