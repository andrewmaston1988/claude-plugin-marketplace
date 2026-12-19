pub mod spawn;
pub mod sync;
pub mod win_cmd;

pub use spawn::{AsyncSpawnOptions, AsyncSpawned, spawn_async};
pub use sync::*;
pub use win_cmd::{Spawnable, quote_arg_win, resolve_executable, to_spawnable, windows_command_line_length};

/// Split a command string into argv words (double quotes group, whitespace splits;
/// mirrors `src/notify.mjs:splitCommand`). Shared by `notify.rs` and `coverage/mod.rs`.
pub fn split_command(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    for ch in line.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    out.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            c => {
                cur.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        out.push(cur);
    }
    out
}
