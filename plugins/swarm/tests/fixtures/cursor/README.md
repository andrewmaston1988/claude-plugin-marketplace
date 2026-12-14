# Cursor agent CLI fixtures

Captured 2026-11-28 on CLI `2026.11.22-e9042b2` (Windows), model `grok-4.7-low` only. Each capture is `<name>.stdout`, `<name>.stderr`, `<name>.exit`. They are the input for `cursor-stream` and `cursor` tests; do not hand-edit.

| Name | Command | Shows |
|---|---|---|
| `models` | `agent models` | Catalog text, `<id> - <display name>` rows (286 lines), `auto (default)`, `-fast` rows, tip line. Exit 0 |
| `print` | `-p "Read probe.txt and reply with only its content." --output-format stream-json --model grok-4.7-low --workspace <repo> --trust` | Tool-using run: `readToolCall` of `probe.txt` (`APPLE\n`), two assistant events (`I'll read...`, `APPLE`), `result`. Exit 0 |
| `resume` | same flags plus `--resume <session_id of print>` and prompt `Reply with one word: OK` | Same `session_id`; stdout holds only the new turn; init `model` is `Grok 4.7 256K Low`. Exit 0 |
| `write` | prompt asks to create `wrote.txt` containing `WRITTEN` | `editToolCall` `success` (the file was created; ask mode not used). Exit 0 |
| `badmodel` | `--model not-a-cursor-model` | stdout empty, stderr `Cannot use this model: ...` + catalog. Exit 1 |
| `untrusted` | fresh dir, no `--trust` | stdout empty, stderr `Workspace Trust Required`. Exit 1 |
| `range` | prompt asks the read tool for `big.txt` (300 lines) with offset 100, limit 5 | See finding |
| `refused` | trimmed from the 2026-12-12 `drone-link-implement-1` `implement-server-api` leaf (WSL, `composer-2.5`) | `cd … && git log` refused, then `git -C … log` accepted; `cargo` and `npm` refused and never accepted; final `result` still `subtype:"success", is_error:false`. Exit 0 |

## Read-range finding

The read tool accepts a range. `readToolCall.args` is `{"path":..., "offset":100, "limit":5}`; `result.success.content` is `line 100`..`line 104` (the five lines, 1-based offset), with `readRange` `{"startLine":100,"endLine":104}`, `totalLines` 301, `exceededLimit` false. So `totalLines` counts the trailing newline as a line (`probe.txt` `APPLE\n` gives `totalLines` 2, `readRange` 1..2), and a ranged read's `content` is only the slice: coverage must use `readRange`, not line count of `content` from line 1. `args` carries no `offset`/`limit` for an unranged read.

## Sanitising

`<TMP>` replaces the disposable temp directory, `<USER>` the account/user name, `<EMAIL>` the login email. Every UUID (session, request, model-call, tool-call ids) is mapped to `00000000-0000-4000-8000-<n>` consistently across files, so `print` and `resume` still share one `session_id`; `fc_<hex>` ids become `fc_<ID>`. Everything else is byte-faithful.

## Capture note

Cursor's CLI loads Claude Code hooks from `~/.claude/settings.json` and runs them on every tool call. Under a Git Bash parent the hook wrapper failed (`Hook blocked with message: ... syntax error near unexpected token`), so `readToolCall`, `editToolCall` and shell calls came back `error` / `rejected` and no file was read or written. These captures ran with `USERPROFILE` pointed at an empty temp dir (auth still resolved) so no hooks loaded. Hook-blocked streams were not kept.
