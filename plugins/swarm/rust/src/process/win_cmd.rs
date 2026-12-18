use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;

use crate::process::sync;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spawnable {
    pub cmd: String,
    pub args: Vec<String>,
}

fn node_shim_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)node(?:\.exe)?\s+"([^"]+)"\s+%\*"#).unwrap())
}

fn is_win_ext(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.ends_with(".exe")
        || lower.ends_with(".cmd")
        || lower.ends_with(".bat")
        || lower.ends_with(".com")
}

fn is_bat_or_cmd(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.ends_with(".bat") || lower.ends_with(".cmd")
}

/// Port of `resolveExecutable` (`src/dispatch.mjs:125-139`).
pub fn resolve_executable(cmd: &str, cache: Option<&mut HashMap<String, String>>) -> String {
    if !cfg!(windows) {
        return cmd.to_string();
    }
    if Path::new(cmd).is_absolute() || cmd.contains('\\') || cmd.contains('/') {
        return cmd.to_string();
    }
    if let Some(ref c) = cache {
        if let Some(hit) = c.get(cmd) {
            return hit.clone();
        }
    }
    let out = sync::run("where", &[cmd], None, Some(Duration::from_secs(5)));
    let resolved = if out.status == Some(0) {
        let lines: Vec<&str> = out.stdout_lines().collect();
        lines
            .iter()
            .copied()
            .find(|l| is_win_ext(l))
            .or_else(|| lines.first().copied())
            .unwrap_or(cmd)
            .to_string()
    } else {
        cmd.to_string()
    };
    if let Some(c) = cache {
        c.insert(cmd.to_string(), resolved.clone());
    }
    resolved
}

/// Port of `quoteArgWin` (`src/dispatch.mjs:147-163`): CreateProcess argv quoting.
pub fn quote_arg_win(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c.is_whitespace() || c == '"') {
        return arg.to_string();
    }
    let mut result = String::with_capacity(arg.len() + 2);
    result.push('"');
    let mut backslashes = 0usize;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
        } else if c == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                result.push('\\');
            }
            result.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                result.push('\\');
            }
            result.push(c);
            backslashes = 0;
        }
    }
    for _ in 0..(backslashes * 2) {
        result.push('\\');
    }
    result.push('"');
    result
}

/// Port of `windowsCommandLineLength` (`src/dispatch.mjs:165-167`).
pub fn windows_command_line_length(argv: &[String]) -> usize {
    argv.iter()
        .map(|a| quote_arg_win(a))
        .collect::<Vec<_>>()
        .join(" ")
        .len()
}

/// Port of `toSpawnable` (`src/dispatch.mjs:169-186`): resolves `.cmd`/`.bat` shims on
/// Windows and peels thin `node "<script>" %*` wrappers; refuses opaque `.cmd` files
/// rather than routing prompts through `cmd.exe`.
pub fn to_spawnable(
    argv: &[String],
    node_exe: &str,
    cache: Option<&mut HashMap<String, String>>,
) -> Result<Spawnable, String> {
    let Some((first, rest)) = argv.split_first() else {
        return Err("empty argv".to_string());
    };
    if !cfg!(windows) {
        return Ok(Spawnable {
            cmd: first.clone(),
            args: rest.to_vec(),
        });
    }
    let cmd = resolve_executable(first, cache);
    if !is_bat_or_cmd(&cmd) {
        return Ok(Spawnable {
            cmd,
            args: rest.to_vec(),
        });
    }
    peel_cmd_shim(&cmd, rest, node_exe)
}

pub fn peel_cmd_shim(cmd: &str, rest: &[String], node_exe: &str) -> Result<Spawnable, String> {
    if let Ok(content) = fs::read_to_string(cmd) {
        if let Some(cap) = node_shim_re().captures(&content) {
            if let Some(m) = cap.get(1) {
                let dir = Path::new(cmd)
                    .parent()
                    .map(|p| format!("{}{}", p.display(), std::path::MAIN_SEPARATOR))
                    .unwrap_or_default();
                let script = replace_dp0(m.as_str(), &dir);
                let mut args = Vec::with_capacity(rest.len() + 1);
                args.push(script);
                args.extend_from_slice(rest);
                return Ok(Spawnable {
                    cmd: node_exe.to_string(),
                    args,
                });
            }
        }
    }
    Err(format!(
        "cannot spawn '{cmd}': it is not a node shim, and routing it through cmd.exe would re-parse the arguments (a prompt containing quotes comes out mangled); point the config at the real executable this launcher wraps"
    ))
}

fn replace_dp0(input: &str, dir: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let needle = "%~dp0";
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while let Some(pos) = lower[i..].find(needle) {
        out.push_str(&input[i..i + pos]);
        out.push_str(dir);
        i += pos + needle.len();
    }
    out.push_str(&input[i..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;

    #[test]
    fn quote_arg_win_handles_spaces_quotes_and_trailing_backslashes() {
        assert_eq!(quote_arg_win("plain"), "plain");
        assert_eq!(quote_arg_win("a b"), "\"a b\"");
        assert_eq!(quote_arg_win(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(quote_arg_win(r"C:\path with space\"), r#""C:\path with space\\""#);
    }

    #[test]
    fn peel_cmd_shim_unwraps_node_shim_and_refuses_opaque_cmd() {
        let dir = swarm_temp_dir("win-cmd-").unwrap();
        let shim = dir.join("tool.cmd");
        fs::write(&shim, "@echo off\r\nnode \"%~dp0cli.js\" %*\r\n").unwrap();
        let res = peel_cmd_shim(
            &shim.to_string_lossy(),
            &["--flag".into(), r#"say "hi" & | >"#.into()],
            "node.exe",
        )
        .unwrap();
        assert_eq!(res.cmd, "node.exe");
        assert!(res.args[0].ends_with("cli.js"));
        assert_eq!(res.args[1], "--flag");
        assert_eq!(res.args[2], r#"say "hi" & | >"#);

        let opaque = dir.join("opaque.cmd");
        fs::write(&opaque, "@echo off\r\necho hi %*\r\n").unwrap();
        let err = peel_cmd_shim(&opaque.to_string_lossy(), &[], "node.exe").unwrap_err();
        assert!(err.contains("it is not a node shim"));
        let _ = fs::remove_dir_all(&dir);
    }
}
